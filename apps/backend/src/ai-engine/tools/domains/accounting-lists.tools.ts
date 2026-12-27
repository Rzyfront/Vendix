import { RequestContextService } from '../../../common/context/request-context.service';
import { RegisteredTool } from '../interfaces/tool.interface';
import { BudgetsService } from '../../../domains/store/accounting/budgets/budgets.service';
import { CreateBudgetDto } from '../../../domains/store/accounting/budgets/dto/create-budget.dto';
import { UpdateBudgetDto } from '../../../domains/store/accounting/budgets/dto/update-budget.dto';
import {
  BudgetLineItemDto,
  UpdateBudgetLinesDto,
} from '../../../domains/store/accounting/budgets/dto/update-budget-lines.dto';
import { ChartOfAccountsService } from '../../../domains/store/accounting/chart-of-accounts/chart-of-accounts.service';
import { FiscalPeriodsService } from '../../../domains/store/accounting/fiscal-periods/fiscal-periods.service';
import { FixedAssetCategoriesService } from '../../../domains/store/accounting/fixed-assets/fixed-asset-categories.service';
import { CreateFixedAssetCategoryDto } from '../../../domains/store/accounting/fixed-assets/dto/create-category.dto';
import { UpdateFixedAssetCategoryDto } from '../../../domains/store/accounting/fixed-assets/dto/update-category.dto';
import { buildStoreListTools, ListRow, ListValues } from './store-list.factory';
import {
  allPages,
  amount,
  choice,
  day,
  description,
  integer,
  nameField,
  SAVE_RULES,
} from './store-list.fields';
import { pesos } from './bulk-write.helpers';
import { toValidatedDto } from './tool-write-helpers';

/**
 * Listas contables que no mueven dinero ni asientos: presupuestos en borrador y
 * categorías de activos fijos. Aprobar un presupuesto sigue en su pantalla.
 */

const DOMAIN = 'finance-ops';
const BUDGET_STATES = {
  draft: 'borrador',
  approved: 'aprobado',
  active: 'activo',
  closed: 'cerrado',
};
const MONTHS = Array.from(
  { length: 12 },
  (_, index) => `month_${String(index + 1).padStart(2, '0')}` as const,
);
const MONTH_NAMES = [
  'ene', 'feb', 'mar', 'abr', 'may', 'jun',
  'jul', 'ago', 'sep', 'oct', 'nov', 'dic',
];

interface BudgetAccount {
  name: string;
  /** Activa y con movimientos propios: las agrupadoras nunca muestran gasto. */
  usable: boolean;
}
interface BudgetLine {
  account_id: number;
  months: number[];
}

const linesOf = (row: ListRow): BudgetLine[] =>
  (row.budget_lines ?? [])
    .map((line: any) => ({
      account_id: line.account_id,
      months: MONTHS.map((month) => Number(line[month] ?? 0)),
    }))
    .sort((a: BudgetLine, b: BudgetLine) => a.account_id - b.account_id);

const monthsText = (months: number[]): string => {
  if (months.every((value) => value === months[0]))
    return `${pesos(months[0])} cada mes`;
  return months
    .map((value, index) => (value ? `${MONTH_NAMES[index]} ${pesos(value)}` : null))
    .filter(Boolean)
    .join(', ');
};

export function createBudgetListTools(deps: {
  budgetsService: BudgetsService;
  fiscalPeriodsService: FiscalPeriodsService;
  chartOfAccountsService: ChartOfAccountsService;
}): RegisteredTool[] {
  const { budgetsService, fiscalPeriodsService, chartOfAccountsService } = deps;
  const readAll = () =>
    allPages(async (page, limit) => {
      const { data, meta } = await budgetsService.findAll({ page, limit });
      return { rows: data, total: meta.total };
    });
  /** Solo los borradores se cambian: son los únicos que traen sus cuentas. */
  const withLines = async () => {
    const out: ListRow[] = [];
    for (const row of await readAll())
      out.push(row.status === 'draft' ? await budgetsService.findOne(row.id) : row);
    return out;
  };
  const saveLines = async (id: number, lines: BudgetLine[]) => {
    const body = {
      lines: lines.map(({ account_id, months }) => ({
        account_id,
        ...Object.fromEntries(MONTHS.map((month, index) => [month, months[index]])),
      })) as BudgetLineItemDto[],
    };
    const checked = toValidatedDto(UpdateBudgetLinesDto, body);
    if (!checked.ok) throw new Error(checked.message);
    return budgetsService.updateLines(id, checked.dto);
  };

  return buildStoreListTools({
    domain: DOMAIN,
    one: 'presupuesto',
    many: 'presupuestos',
    load: withLines,
    name: (row) => row.name,
    read: {
      tool: 'list_budgets',
      description:
        'Lista los presupuestos con su periodo, estado y cuántas cuentas tienen. Úsala para «¿qué presupuestos hay?» o para saber el budget_id antes de comparar con lo ejecutado. No la uses para ver en qué se pasaron (get_budget_variance). No tiene requisitos. Devuelve cada presupuesto y si es de esta tienda o de la organización.',
      permissions: ['store:accounting:budgets:read'],
      synonyms: ['presupuestos', 'presupuesto anual', 'lista de presupuestos'],
      loadWith: readAll,
      columns: (row) => ({
        name: row.name,
        description: row.description ?? null,
        status: row.status,
        period: row.fiscal_period?.name ?? null,
        from: day(row.fiscal_period?.start_date),
        to: day(row.fiscal_period?.end_date),
        variance_threshold: amount(row.variance_threshold),
        accounts: row._count?.budget_lines ?? 0,
        owner: row.owner_label ?? 'Esta tienda',
      }),
    },
    save: {
      tool: 'save_budgets',
      description: `Crea presupuestos en borrador o cambia su nombre, descripción, alerta de desvío y lo presupuestado por cuenta y mes. Úsala para «arma el presupuesto 2027 con arriendo de 3 millones al mes». No la uses para aprobarlo, activarlo o cerrarlo, que se hace en Contabilidad › Presupuestos, ni para compararlo (get_budget_variance). Requiere el periodo (list_fiscal_periods) al crear y las cuentas de find_puc_account con only_postable=true; aprobado ya no se cambia. ${SAVE_RULES}`,
      createPermission: 'store:accounting:budgets:create',
      updatePermission: 'store:accounting:budgets:update',
      synonyms: ['crear presupuesto', 'presupuestar gastos por mes', 'editar presupuesto'],
      fiscalResponsibility: 'standard',
      fields: [
        nameField(255),
        description(500),
        {
          key: 'fiscal_period_id',
          label: 'Periodo',
          schema: { type: 'number' },
          required: true,
          createOnly: true,
          lookup: {
            load: async () =>
              new Map(
                (await fiscalPeriodsService.findAll()).map((row) => [
                  row.id,
                  row.name,
                ]),
              ),
            missing: 'ese periodo contable no existe',
          },
        },
        {
          key: 'variance_threshold',
          label: 'Alerta de desvío (%)',
          schema: { type: 'number' },
          min: 0,
          max: 999,
          nullable: true,
        },
        {
          key: 'lines',
          label: 'Presupuestado',
          schema: {
            type: 'array',
            description: 'Cuentas que se agregan o cambian; las demás quedan igual',
            items: {
              type: 'object',
              properties: {
                account_id: { type: 'number' },
                months: {
                  type: 'array',
                  items: { type: 'number' },
                  description: '12 valores, de enero a diciembre',
                },
              },
              required: ['account_id', 'months'],
            },
          },
          from: linesOf,
          // Una cuenta en cero es lo mismo que no tenerla: así se puede deshacer.
          compare: (value: BudgetLine[]) =>
            value.filter(({ months }) => months.some(Boolean)),
          refs: async (values) => {
            const ids = [
              ...new Set(
                values.flat().map((line) => Number(line?.account_id)),
              ),
            ].filter((id) => id > 0);
            if (!ids.length) return new Map();
            const accounts = await chartOfAccountsService.findAll({
              ids,
              limit: ids.length,
            });
            return new Map(
              accounts.map((row: any): [number, BudgetAccount] => [
                row.id,
                {
                  name: `${row.code} ${row.name}`,
                  usable: row.accepts_entries && row.is_active,
                },
              ]),
            );
          },
          merge: (value: BudgetLine[], current) => {
            const all = new Map(
              (current ? linesOf(current) : []).map((line) => [
                line.account_id,
                line,
              ]),
            );
            for (const line of value)
              all.set(Number(line.account_id), {
                account_id: Number(line.account_id),
                months: line.months,
              });
            return [...all.values()].sort((a, b) => a.account_id - b.account_id);
          },
          problem: (
            value: BudgetLine[],
            accounts: Map<number, BudgetAccount>,
            current,
          ) => {
            const wrong = value.find(
              ({ months }) =>
                !Array.isArray(months) ||
                months.length !== 12 ||
                months.some((month) => !(Number(month) >= 0)),
            );
            if (wrong)
              return 'cada cuenta lleva 12 valores, uno por mes, sin negativos';
            const missing = value.find(({ account_id }) => !accounts.has(account_id));
            if (missing)
              return `la cuenta con id ${missing.account_id} no existe en el plan de cuentas de esta tienda`;
            // Lo que ya tenía el presupuesto se respeta, y siempre se puede dejar en cero.
            const had = new Map(
              (current ? linesOf(current) : []).map((line) => [
                line.account_id,
                String(line.months),
              ]),
            );
            const idle = value.find(
              ({ account_id, months }) =>
                !accounts.get(account_id)!.usable &&
                months.some(Boolean) &&
                had.get(account_id) !== String(months),
            );
            return idle
              ? `la cuenta ${accounts.get(idle.account_id)!.name} está inactiva o solo agrupa a otras y nunca mostraría gasto: elige una subcuenta que reciba movimientos`
              : null;
          },
          text: (value: BudgetLine[], other: BudgetLine[] | null, accounts?: Map<number, BudgetAccount>) => {
            const rest = new Map(
              (other ?? []).map((line) => [line.account_id, String(line.months)]),
            );
            return (
              value
                .filter((line) => rest.get(line.account_id) !== String(line.months))
                .map(
                  (line) =>
                    `${accounts?.get(line.account_id)?.name ?? `cuenta ${line.account_id}`}: ${monthsText(line.months)}`,
                )
                .join('; ') || 'sin presupuestar'
            );
          },
        },
      ],
      dto: { create: CreateBudgetDto, update: UpdateBudgetDto },
      checkWith: 'list_budgets',
      replaces: true,
      check: ({ values, current }, { rows, planned }) => {
        if (current?.owner_scope === 'organization')
          return 'es de la organización: desde la tienda solo se consulta';
        if (current && current.status !== 'draft')
          return `está ${BUDGET_STATES[current.status as keyof typeof BUDGET_STATES] ?? 'cerrado'}: solo se cambia en borrador`;
        // El nombre se repite de un periodo a otro, pero no dentro del mismo.
        const name = values.name ?? current?.name;
        const period = Number(values.fiscal_period_id ?? current?.fiscal_period_id);
        const repeats = (row: ListValues, base?: ListRow | null) =>
          (row.name ?? base?.name) === name &&
          Number(row.fiscal_period_id ?? base?.fiscal_period_id) === period;
        if (
          values.name &&
          (rows.some(
            (row) =>
              row.id !== current?.id &&
              row.owner_scope !== 'organization' &&
              repeats(row),
          ) ||
            planned.some((line) => repeats(line.values, line.current)))
        )
          return `ya hay un presupuesto «${name}» en ese periodo`;
        const held = RequestContextService.getContext();
        const permissions = held?.permissions?.length
          ? held.permissions
          : (held?.roles ?? []);
        return !current &&
          values.lines &&
          !permissions.includes('store:accounting:budgets:update')
          ? 'tu rol crea presupuestos pero no les pone cuentas'
          : null;
      },
      toCreate: ({ lines: _lines, ...values }) => values,
      toUpdate: ({ lines: _lines, ...values }) => values,
      create: async (dto, _context, { lines }) => {
        const budget = await budgetsService.create(dto);
        if (lines) {
          try {
            await saveLines(budget.id, lines);
          } catch (error) {
            // El presupuesto ya existe: no puede contarse como «no se guardó».
            throw new Error(`Presupuesto ${budget.id} sin cuentas: ${error}`);
          }
        }
        return budget;
      },
      update: async (id, dto, _context, { lines, ...rest }) => {
        if (Object.keys(rest).length) await budgetsService.update(id, dto);
        if (!lines) return;
        const wanted = new Set(lines.map((line: BudgetLine) => line.account_id));
        const current = linesOf(await budgetsService.findOne(id));
        // Al deshacer, la cuenta que no estaba vuelve a cero.
        try {
          await saveLines(id, [
            ...lines,
            ...current
              .filter((line) => !wanted.has(line.account_id))
              .map(({ account_id }) => ({ account_id, months: MONTHS.map(() => 0) })),
          ]);
        } catch (error) {
          // Lo demás ya quedó: no puede contarse como «no se guardó».
          if (Object.keys(rest).length)
            throw new Error(`Presupuesto ${id} sin sus cuentas: ${error}`);
          throw error;
        }
      },
    },
  });
}

export function createFixedAssetCategoryTools(deps: {
  fixedAssetCategoriesService: FixedAssetCategoriesService;
}): RegisteredTool[] {
  const { fixedAssetCategoriesService } = deps;
  const methods = {
    straight_line: 'línea recta',
    declining_balance: 'saldos decrecientes',
  };
  return buildStoreListTools({
    domain: DOMAIN,
    one: 'categoría de activos',
    many: 'categorías de activos',
    feminine: true,
    load: () => fixedAssetCategoriesService.findAll(),
    name: (row) => row.name,
    read: {
      tool: 'list_fixed_asset_categories',
      description:
        'Lista las categorías de activos fijos (equipos, muebles, vehículos) con su vida útil, forma de depreciar y porcentaje de salvamento. Úsala para «¿en cuántos meses se deprecian los computadores?». No la uses para ver los activos comprados (list_fixed_assets). No tiene requisitos. Devuelve cada categoría, sus cuentas contables y cuántos activos tiene.',
      permissions: ['store:accounting:fixed_assets:read'],
      synonyms: ['categorías de activos fijos', 'vida útil', 'tipos de activo'],
      columns: (row) => ({
        name: row.name,
        default_useful_life_months: row.default_useful_life_months,
        default_depreciation_method: row.default_depreciation_method,
        default_salvage_percentage: amount(row.default_salvage_percentage),
        asset_account_code: row.asset_account_code ?? null,
        depreciation_account_code: row.depreciation_account_code ?? null,
        expense_account_code: row.expense_account_code ?? null,
        assets: row._count?.fixed_assets ?? 0,
      }),
    },
    save: {
      tool: 'save_fixed_asset_categories',
      description: `Crea categorías de activos fijos o cambia su nombre, vida útil, forma de depreciar y porcentaje de salvamento. Úsala para «crea la categoría Herramientas a 60 meses». No la uses para registrar un activo ni para sus cuentas contables, que se cambian en Contabilidad › Activos fijos. Requiere el nombre al crear; aplica a los activos que se registren después y la comparten todas las tiendas. ${SAVE_RULES}`,
      createPermission: 'store:accounting:fixed_assets:write',
      updatePermission: 'store:accounting:fixed_assets:write',
      synonyms: ['crear categoría de activos', 'cambiar vida útil', 'depreciación por defecto'],
      fiscalResponsibility: 'standard',
      fields: [
        nameField(150),
        integer('default_useful_life_months', 'Vida útil en meses', 1, 1200),
        choice('default_depreciation_method', 'Depreciación', methods),
        {
          key: 'default_salvage_percentage',
          label: 'Salvamento (%)',
          schema: { type: 'number' },
          min: 0,
          max: 100,
        },
      ],
      dto: {
        create: CreateFixedAssetCategoryDto,
        update: UpdateFixedAssetCategoryDto,
      },
      unique: [{ key: 'name', label: 'el nombre' }],
      note: 'Estas categorías se comparten con las demás tiendas de la organización.',
      checkWith: 'list_fixed_asset_categories',
      create: (dto) => fixedAssetCategoriesService.create(dto),
      update: (id, dto) => fixedAssetCategoriesService.update(id, dto),
    },
  });
}
