import { readBack } from './read-back';
import {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import { FixedAssetsService } from '../../../domains/store/accounting/fixed-assets/fixed-assets.service';
import { BudgetVarianceService } from '../../../domains/store/accounting/budgets/budget-variance.service';
import { ReconciliationService } from '../../../domains/store/accounting/bank-reconciliation/reconciliation.service';
import { ReconciliationMatchingService } from '../../../domains/store/accounting/bank-reconciliation/reconciliation-matching.service';
import { ConsolidationService } from '../../../domains/store/accounting/consolidation/consolidation.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { toolErrorMessage, toolFailure } from '../tool-error-guide';
import { pageInfo, pageParameters, pageRows } from '../tool-page';

/**
 * Familia finance-ops de Vexi (paso 12, track B). 4 reads (`readOnly: true`)
 * + 2 writes con confirmación (F-96, F-99). Cubre activos fijos,
 * depreciación, variación presupuestal, conciliación bancaria y
 * consolidación multi-tienda.
 *
 * Contratos que respeta esta familia:
 * - Wrappers finos sobre los services del dominio contable; sin acceso
 *   directo a base de datos en tools. El scope tenant lo resuelve cada
 *   service (StorePrismaService).
 * - Cadenas read→write: run_depreciation←F-95 (activos activos),
 *   auto_match_bank←F-98 (conciliación no completada). Todo handler
 *   re-verifica sus precondiciones: el preview es proyección, no transacción.
 * - Permisos verificados en controllers: `store:accounting:fixed_assets:*`
 *   en `fixed-assets.controller.ts`, `store:accounting:budgets:read` en
 *   `budgets.controller.ts`, `store:accounting:bank_reconciliation:*` en
 *   `reconciliation.controller.ts` (`:id/auto-match` exige `:update`),
 *   `store:accounting:consolidation:read` en `consolidation.controller.ts`.
 */

export interface FinanceOpsToolDeps {
  fixedAssetsService: FixedAssetsService;
  budgetVarianceService: BudgetVarianceService;
  reconciliationService: ReconciliationService;
  reconciliationMatchingService: ReconciliationMatchingService;
  consolidationService: ConsolidationService;
}

const PERM_FIXED_ASSETS_READ = 'store:accounting:fixed_assets:read';
const PERM_FIXED_ASSETS_WRITE = 'store:accounting:fixed_assets:write';
const PERM_BUDGETS_READ = 'store:accounting:budgets:read';
const PERM_RECONCILIATION_READ = 'store:accounting:bank_reconciliation:read';
const PERM_RECONCILIATION_UPDATE =
  'store:accounting:bank_reconciliation:update';
const PERM_CONSOLIDATION_READ = 'store:accounting:consolidation:read';

const CONSOLIDATION_STATUSES = [
  'draft',
  'in_progress',
  'completed',
  'cancelled',
] as const;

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
      return JSON.stringify(toolFailure(error, 'finance-ops'));
    }
  };

const BUDGET_NEXT_STEP =
  'Busca el presupuesto con list_budgets.';

const CONSOLIDATION_NEXT_STEP =
  'La consolidación solo existe en organizaciones con varias tiendas; se administra en Organización → Contabilidad → Consolidación.';

/** Copies only the named keys that exist in the row. */
function pick(
  row: Record<string, any> | null | undefined,
  keys: readonly string[],
): Record<string, any> | null {
  if (!row) return null;
  return Object.fromEntries(
    keys.filter((key) => row[key] !== undefined).map((key) => [key, row[key]]),
  );
}

function fixedAssetRow(row: Record<string, any>) {
  const cost = Number(row.acquisition_cost);
  const accumulated = Number(row.accumulated_depreciation);
  return {
    ...pick(row, [
      'id',
      'asset_number',
      'name',
      'status',
      'acquisition_date',
      'acquisition_cost',
      'accumulated_depreciation',
      'useful_life_months',
      'depreciation_start_date',
      'owner_label',
    ]),
    category: row.category?.name,
    book_value:
      row.book_value ??
      (Number.isFinite(cost) && Number.isFinite(accumulated)
        ? Math.round((cost - accumulated) * 100) / 100
        : undefined),
  };
}

/** Without account numbers, chart links or the user who created it. */
function reconciliationRow(row: Record<string, any>) {
  return {
    ...pick(row, [
      'id',
      'bank_account_id',
      'period_start',
      'period_end',
      'status',
      'completed_at',
      'opening_balance',
      'statement_balance',
      'reconciled_balance',
      'difference',
      'difference_to_explain',
      'book_balance',
      'can_operate',
      'previous_method',
      '_count',
    ]),
    bank_account: pick(row.bank_account, ['id', 'name', 'bank_name']) ?? undefined,
  };
}

function previewError(
  target: string,
  message: string,
  domain: string,
): ToolPreview {
  return { status: 'error', target, changes: [], message, domain };
}

function clampLimit(value: unknown, fallback = 20): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(100, Math.max(1, Math.floor(n)));
}

function clampPage(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.floor(n);
}

function isValidMonth(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 12
  );
}

function isValidYear(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 2000 &&
    value <= 2100
  );
}

function isValidId(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    (value as number) > 0
  );
}

export function createFinanceOpsTools(
  deps: FinanceOpsToolDeps,
): RegisteredTool[] {
  return [
    // ─── F-95: list_fixed_assets ───────────────────────────────────
    {
      name: 'list_fixed_assets',
      version: '1',
      domain: 'finance-ops',
      readOnly: true,
      description:
        'Muestra los activos fijos con su valor en libros. Úsala para «¿qué activos tenemos?» o «¿cuánto vale en libros el computador?», y antes de proponer run_depreciation. No la uses para depreciar (run_depreciation) ni para registrar, vender o dar de baja un activo, que se hace en Contabilidad → Activos fijos. No tiene requisitos. Devuelve por activo número, nombre, estado, categoría, costo, depreciación acumulada y valor en libros, de a 20 (máximo 100 con limit; sigue con page), y el total.',
      parameters: {
        type: 'object',
        properties: {
          search: {
            type: 'string',
            description: 'Texto a buscar en el nombre, el número o la descripción.',
          },
          status: {
            type: 'string',
            description:
              'Estado del activo: active, fully_depreciated, retired o disposed.',
          },
          category_id: {
            type: 'number',
            description: 'Categoría de activo (sale de list_fixed_asset_categories).',
          },
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description: 'Filas por página (por defecto 20, máximo 100).',
          },
        },
      },
      requiredPermissions: [PERM_FIXED_ASSETS_READ],
      handler: guard(async (args) => {
        const query: Record<string, any> = {
          page: clampPage(args.page),
          limit: clampLimit(args.limit),
        };
        if (typeof args.search === 'string' && args.search.trim()) {
          query.search = args.search.trim();
        }
        if (typeof args.status === 'string' && args.status.trim()) {
          query.status = args.status.trim();
        }
        if (isValidId(Number(args.category_id))) {
          query.category_id = Number(args.category_id);
        }
        const result = (await deps.fixedAssetsService.findAll(
          query as any,
        )) as unknown as Record<string, any>;
        const rows = (result?.data ?? []) as Array<Record<string, any>>;
        const total = Number(result?.meta?.total ?? rows.length);
        return {
          data: rows.map(fixedAssetRow),
          meta: result?.meta ?? null,
          ...pageInfo({
            shown: rows.length,
            total,
            offset: (query.page - 1) * query.limit,
            next: `page=${query.page + 1}`,
          }),
          summary: { total_assets: total },
        };
      }),
    },

    // ─── F-96: run_depreciation (write) ──────────────────────────────
    {
      name: 'run_depreciation',
      version: '1',
      domain: 'finance-ops',
      irreversible: true,
      description:
        'Registra la depreciación de un mes: un asiento por cada activo activo. Úsala para «corre la depreciación de marzo», después de confirmar con list_fixed_assets qué se deprecia; exige confirmación porque en la práctica es irreversible. No la uses para consultar valores en libros (list_fixed_assets) ni para asientos manuales (create_journal_entry). Requiere que el mes no esté cerrado ni en cierre, y solo entran activos cuya depreciación ya había empezado. Devuelve cuántos activos se depreciaron, el total y el detalle; los meses ya corridos se omiten sin duplicar.',
      parameters: {
        type: 'object',
        properties: {
          year: {
            type: 'number',
            description: 'Año a depreciar, entre 2000 y 2100.',
          },
          month: {
            type: 'number',
            description: 'Mes a depreciar (1 a 12).',
          },
        },
        required: ['year', 'month'],
      },
      requiredPermissions: [PERM_FIXED_ASSETS_WRITE],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      preview: async (args) => {
        const year = Number(args?.year);
        const month = Number(args?.month);
        if (!isValidYear(year) || !isValidMonth(month)) {
          return previewError(
            'Depreciación mensual',
            'Periodo inválido: el año va entre 2000 y 2100 y el mes entre 1 y 12. Pregunta a la persona qué mes quiere depreciar.',
            'finance-ops',
          );
        }
        let active: Array<Record<string, any>>;
        let total = 0;
        try {
          const result = (await deps.fixedAssetsService.findAll({
            status: 'active',
            page: 1,
            limit: 100,
          } as any)) as unknown as Record<string, any>;
          active = (result?.data ?? result ?? []) as Array<
            Record<string, any>
          >;
          if (!Array.isArray(active)) active = [];
          total = Number(result?.meta?.total ?? active.length);
        } catch (error: any) {
          return previewError(
            `Depreciación ${year}-${String(month).padStart(2, '0')}`,
            `No se pudo leer los activos activos: ${toolErrorMessage(error)}. Revísalos con list_fixed_assets.`,
            'finance-ops',
          );
        }
        if (active.length === 0) {
          return previewError(
            `Depreciación ${year}-${String(month).padStart(2, '0')}`,
            'No hay activos activos que depreciar: nada que correr. Revisa los activos con list_fixed_assets; se registran en Contabilidad → Activos fijos.',
            'finance-ops',
          );
        }
        const shown = active.slice(0, 10);
        return {
          status: 'warning',
          target: `Depreciación ${year}-${String(month).padStart(2, '0')} — ${total} activo(s)`,
          changes: [
            {
              field: 'period',
              label: 'Periodo',
              from: null,
              to: `${year}-${String(month).padStart(2, '0')}`,
            },
            {
              field: 'assets',
              label: 'Activos a depreciar',
              from: 0,
              to: total,
            },
          ],
          message: `Se deprecian: ${shown.map((a) => a.asset_number ?? a.name ?? `#${a.id}`).join(', ')}${total > 10 ? ` y ${total - 10} más` : ''}. Los periodos ya corridos se omiten sin duplicar.`,
          domain: 'finance-ops',
        };
      },
      handler: guard(async (args) => {
        const year = Number(args?.year);
        const month = Number(args?.month);
        if (!isValidYear(year) || !isValidMonth(month)) {
          return {
            error:
              'Periodo inválido: el año va entre 2000 y 2100 y el mes entre 1 y 12.',
            next_step: 'Pregunta a la persona qué mes quiere depreciar.',
          };
        }
        const result = await deps.fixedAssetsService.runMonthlyDepreciation({
          year,
          month,
        } as any);
        const run = result as unknown as Record<string, any>;
        const details = run?.details;
        return {
          ...run,
          ...(Array.isArray(details) && details.length > 30
            ? {
                details: details.slice(0, 30),
                has_more: true,
                aviso: `Se muestran 30 de ${details.length} activos depreciados; el resto se ve en Contabilidad → Activos fijos.`,
              }
            : {}),
          period: { year, month },
          ...(Array.isArray(details) && details.length > 0
            ? await readBack(
                () =>
                  Promise.all(
                    details
                      .slice(0, 25)
                      .map((d: any) =>
                        deps.fixedAssetsService.getDepreciationHistory(
                          d.asset_id,
                        ),
                      ),
                  ),
                (histories: any[][]) => {
                  const period = `${year}-${String(month).padStart(2, '0')}`;
                  const entries = histories
                    .flat()
                    .filter(
                      (e) =>
                        new Date(e.period_date).toISOString().slice(0, 7) ===
                        period,
                    );
                  return {
                    comprobados: entries.length,
                    de: details.length,
                    total_comprobado: entries.reduce(
                      (sum, e) => sum + Number(e.depreciation_amount),
                      0,
                    ),
                  };
                },
                'list_fixed_assets',
              )
            : {}),
        };
      }),
    },

    // ─── F-97: get_budget_variance ───────────────────────────────────
    {
      name: 'get_budget_variance',
      version: '1',
      domain: 'finance-ops',
      readOnly: true,
      description:
        'Compara lo presupuestado con lo ejecutado según los asientos, cuenta por cuenta. Úsala para «¿cómo vamos contra el presupuesto?» o «¿en qué nos pasamos en marzo?». No la uses para el resultado del negocio sin presupuesto (get_income_statement) ni para crear o cambiar presupuestos (save_budgets). Requiere un presupuesto que ya exista (list_budgets). Devuelve presupuesto, ejecutado y diferencia por cuenta, del mes pedido o del año si omites month, de a 50 cuentas con el total.',
      parameters: {
        type: 'object',
        properties: {
          budget_id: {
            type: 'number',
            description: 'Presupuesto (sale de list_budgets).',
          },
          month: {
            type: 'number',
            description:
              'Mes a evaluar (1 a 12). Si lo omites devuelve el acumulado del año.',
          },
          ...pageParameters(50),
        },
        required: ['budget_id'],
      },
      requiredPermissions: [PERM_BUDGETS_READ],
      handler: guard(async (args) => {
        const budget_id = Number(args?.budget_id);
        if (!Number.isInteger(budget_id) || budget_id <= 0) {
          return {
            error: `budget_id inválido: ${String(args?.budget_id)}.`,
            next_step: `Se necesita el número del presupuesto. ${BUDGET_NEXT_STEP}`,
          };
        }
        if (args?.month !== undefined && !isValidMonth(Number(args.month))) {
          return {
            error: `month inválido: ${String(args?.month)}.`,
            next_step: 'Usa un mes entre 1 y 12, u omítelo para el acumulado.',
          };
        }
        let report: Record<string, any>;
        try {
          report = (await deps.budgetVarianceService.getVarianceReport(
            budget_id,
            args?.month !== undefined ? Number(args.month) : undefined,
          )) as unknown as Record<string, any>;
        } catch (error) {
          const failure = toolFailure(error, 'finance-ops');
          return failure.error_code
            ? { ...failure, next_step: BUDGET_NEXT_STEP }
            : { ...failure };
        }
        const { rows, page } = pageRows<Record<string, any>>(
          report?.lines,
          args,
          50,
        );
        return {
          budget: pick(report?.budget, [
            'id',
            'name',
            'status',
            'fiscal_period_id',
          ]),
          month: report?.month ?? null,
          lines: rows,
          ...page,
          summary: { total_lines: page.total },
        };
      }),
    },

    // ─── F-98: list_reconciliations ──────────────────────────────────
    {
      name: 'list_reconciliations',
      version: '1',
      domain: 'finance-ops',
      readOnly: true,
      description:
        'Lista las conciliaciones bancarias con su saldo de extracto, saldo conciliado y diferencia. Úsala para «¿qué conciliaciones hay pendientes?» y antes de proponer auto_match_bank. No la uses para cruzar los movimientos (auto_match_bank) ni para el libro de la cuenta del banco (get_subsidiary_ledger). No tiene requisitos. Devuelve todas las que coincidan, con la cuenta bancaria (sin su número), el periodo, el estado y los saldos.',
      parameters: {
        type: 'object',
        properties: {
          bank_account_id: {
            type: 'number',
            description: 'Número interno de la cuenta bancaria.',
          },
          status: {
            type: 'string',
            description:
              'Estado de la conciliación: draft, in_progress o completed.',
          },
        },
      },
      requiredPermissions: [PERM_RECONCILIATION_READ],
      handler: guard(async (args) => {
        const query: { bank_account_id?: number; status?: string } = {};
        if (isValidId(Number(args?.bank_account_id))) {
          query.bank_account_id = Number(args.bank_account_id);
        }
        if (typeof args?.status === 'string' && args.status.trim()) {
          query.status = args.status.trim();
        }
        const result = (await deps.reconciliationService.findAll(
          query,
        )) as unknown as Record<string, any>;
        // Stays a flat array: the «conciliar-banco» playbook verifier reads it.
        return Array.isArray(result) ? result.map(reconciliationRow) : result;
      }),
    },

    // ─── F-99: auto_match_bank (write) ───────────────────────────────
    {
      name: 'auto_match_bank',
      version: '1',
      domain: 'finance-ops',
      description:
        'Cruza automáticamente los movimientos del extracto con los registros de una conciliación (exactos, por monto y fecha, y aproximados). Úsala para «cruza el banco» o «concilia el extracto», después de elegir la conciliación con list_reconciliations. No la uses para ver saldos o diferencias (list_reconciliations) ni para cerrar la conciliación o cruzar a mano, que se hace en Contabilidad → Conciliación bancaria. Requiere una conciliación que no esté completada, de una cuenta que tu tienda pueda operar. Devuelve cuántos cruces hizo por tipo y su detalle.',
      parameters: {
        type: 'object',
        properties: {
          reconciliation_id: {
            type: 'number',
            description: 'Número de la conciliación (sale de list_reconciliations).',
          },
        },
        required: ['reconciliation_id'],
      },
      requiredPermissions: [PERM_RECONCILIATION_UPDATE],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      preview: async (args) => {
        const reconciliation_id = Number(args?.reconciliation_id);
        if (!Number.isInteger(reconciliation_id) || reconciliation_id <= 0) {
          return previewError(
            'Cruce bancario',
            'Falta el número de la conciliación o no es válido: consíguelo con list_reconciliations.',
            'finance-ops',
          );
        }
        let reconciliation: Record<string, any>;
        try {
          reconciliation = (await deps.reconciliationService.findOne(
            reconciliation_id,
          )) as unknown as Record<string, any>;
        } catch (error: any) {
          return previewError(
            `Conciliación #${reconciliation_id}`,
            `No se pudo leer la conciliación: ${toolErrorMessage(error)}. Elige una con list_reconciliations.`,
            'finance-ops',
          );
        }
        if (!reconciliation) {
          return previewError(
            `Conciliación #${reconciliation_id}`,
            'La conciliación no existe. Elige una con list_reconciliations.',
            'finance-ops',
          );
        }
        if (reconciliation.status === 'completed') {
          return previewError(
            `Conciliación #${reconciliation_id}`,
            'La conciliación ya está completada: no se puede cruzar. Elige una pendiente con list_reconciliations.',
            'finance-ops',
          );
        }
        const account =
          reconciliation.bank_account?.name ??
          (reconciliation.bank_account_id
            ? `cuenta #${reconciliation.bank_account_id}`
            : 'cuenta bancaria');
        return {
          status: 'ok',
          target: `Conciliación #${reconciliation_id} — ${account}`,
          changes: [
            {
              field: 'auto_match',
              label: 'Cruce automático',
              from: 'pendiente',
              to: 'ejecutado',
            },
          ],
          domain: 'finance-ops',
        };
      },
      handler: guard(async (args) => {
        const reconciliation_id = Number(args?.reconciliation_id);
        if (!Number.isInteger(reconciliation_id) || reconciliation_id <= 0) {
          return {
            error: 'El número de la conciliación no es válido.',
            next_step: 'Consíguelo con list_reconciliations.',
          };
        }
        const reconciliation = (await deps.reconciliationService.findOne(
          reconciliation_id,
        )) as unknown as Record<string, any>;
        if (!reconciliation) {
          return {
            error: `La conciliación #${reconciliation_id} no existe.`,
            next_step: 'Elige una conciliación existente con list_reconciliations.',
          };
        }
        if (reconciliation.status === 'completed') {
          return {
            error: `La conciliación #${reconciliation_id} ya está completada.`,
            next_step: 'Elige una conciliación pendiente con list_reconciliations.',
          };
        }
        const result =
          await deps.reconciliationMatchingService.autoMatch(reconciliation_id);
        const match = result as unknown as Record<string, any>;
        const details = match?.details;
        return {
          matched: true,
          reconciliation_id,
          ...(await readBack(
            () => deps.reconciliationService.findOne(reconciliation_id),
            (fresh: any) => ({
              estado: fresh.status,
              cruces: fresh.matches?.length ?? null,
              diferencia:
                fresh.difference == null ? null : Number(fresh.difference),
            }),
            'list_reconciliations',
          )),
          ...match,
          ...(Array.isArray(details) && details.length > 30
            ? {
                details: details.slice(0, 30),
                has_more: true,
                aviso: `Se muestran 30 de ${details.length} cruces; el resto se ve en Contabilidad → Conciliación bancaria.`,
              }
            : {}),
        };
      }),
    },

    // ─── F-100: get_consolidation_status ─────────────────────────────
    {
      name: 'get_consolidation_status',
      version: '1',
      domain: 'finance-ops',
      readOnly: true,
      orgPanelOnly: true,
      description:
        'Muestra en qué va la consolidación contable entre tiendas. Úsala para «¿en qué va la consolidación?» o «¿qué ajustes tiene la sesión 3?». No la uses para los estados financieros de una sola tienda (get_balance_sheet) ni para crear o cerrar sesiones, que se hace en Organización → Contabilidad → Consolidación. Requiere entrar desde el panel de la organización y que tenga varias tiendas. Devuelve con session_id el estado, el periodo y los ajustes de esa sesión; sin él, las 5 sesiones más recientes (máximo 100 con limit; sigue con page) y el total.',
      parameters: {
        type: 'object',
        properties: {
          session_id: {
            type: 'number',
            description:
              'Número de la sesión a detallar. Si lo omites lista las recientes.',
          },
          status: {
            type: 'string',
            enum: [...CONSOLIDATION_STATUSES],
            description: 'Filtra la lista por estado (solo sin session_id).',
          },
          limit: {
            type: 'number',
            description:
              'Sesiones a listar (por defecto 5) o ajustes de la sesión (por defecto 30); máximo 100.',
          },
          page: {
            type: 'number',
            description: 'Página de sesiones (por defecto 1; solo sin session_id).',
          },
          offset: {
            type: 'number',
            description:
              'Desde qué ajuste seguir (por defecto 0; solo con session_id).',
          },
        },
      },
      requiredPermissions: [PERM_CONSOLIDATION_READ],
      handler: guard(async (args) => {
        // R2 / F9-R10: the consolidation is seen only from the organization;
        // from a store it would expose sibling stores' adjustments.
        if (RequestContextService.getContext()?.app_type !== 'ORG_ADMIN') {
          return {
            error: 'La consolidación se ve desde el panel de la organización.',
            next_step:
              'Pide a un administrador de la organización que la revise en Organización → Contabilidad → Consolidación.',
          };
        }
        if (args?.session_id !== undefined && args.session_id !== null) {
          const session_id = Number(args.session_id);
          if (!Number.isInteger(session_id) || session_id <= 0) {
            return {
              error: `session_id inválido: ${String(args.session_id)}.`,
              next_step:
                'Lista las sesiones sin session_id y usa el número de una.',
            };
          }
          let session: Record<string, any>;
          try {
            session = (await deps.consolidationService.findOneSession(
              session_id,
            )) as unknown as Record<string, any>;
          } catch (error) {
            const failure = toolFailure(error, 'finance-ops');
            return failure.error_code
              ? { ...failure, next_step: CONSOLIDATION_NEXT_STEP }
              : { ...failure };
          }
          const adjustments = pageRows<Record<string, any>>(
            session.adjustments,
            args,
            30,
          );
          return {
            session: {
              id: session.id,
              status: session.status,
              fiscal_period: session.fiscal_period ?? null,
              adjustments_count: session._count?.adjustments ?? null,
              intercompany_count: session._count?.intercompany_txns ?? null,
              adjustments: adjustments.rows.map((row) => ({
                ...pick(row, [
                  'id',
                  'type',
                  'debit',
                  'credit',
                  'debit_amount',
                  'credit_amount',
                  'description',
                  'created_at',
                ]),
                account: pick(row.account, ['code', 'name']) ?? undefined,
                store: row.store?.name,
              })),
              created_at: session.created_at ?? null,
              created_by: session.created_by ?? null,
            },
            ...adjustments.page,
          };
        }
        if (
          args?.status !== undefined &&
          !(CONSOLIDATION_STATUSES as readonly string[]).includes(args.status)
        ) {
          return {
            error: `status desconocido: ${String(args.status)}.`,
            next_step: `Usa uno válido: ${CONSOLIDATION_STATUSES.join(', ')}.`,
          };
        }
        const page = clampPage(args?.page);
        const limit = clampLimit(args?.limit, 5);
        let result: Record<string, any>;
        try {
          result = (await deps.consolidationService.findAllSessions({
            ...(args?.status ? { status: args.status } : {}),
            page,
            limit,
          } as any)) as unknown as Record<string, any>;
        } catch (error) {
          const failure = toolFailure(error, 'finance-ops');
          return failure.error_code
            ? { ...failure, next_step: CONSOLIDATION_NEXT_STEP }
            : { ...failure };
        }
        const sessions = (result?.data ?? []) as Array<Record<string, any>>;
        return {
          sessions: sessions.map((s) => ({
            id: s.id,
            status: s.status,
            fiscal_period: s.fiscal_period ?? null,
            adjustments_count: s._count?.adjustments ?? null,
            intercompany_count: s._count?.intercompany_txns ?? null,
            created_at: s.created_at ?? null,
            created_by: s.created_by ?? null,
          })),
          meta: result?.meta ?? null,
          ...pageInfo({
            shown: sessions.length,
            total: Number(result?.meta?.total ?? sessions.length),
            offset: (page - 1) * limit,
            next: `page=${page + 1}`,
          }),
        };
      }),
    },
  ];
}
