import { ErrorCodes } from '../../../common/errors';
import { readBack } from './read-back';
import {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import { ExpensesService } from '../../../domains/store/expenses/expenses.service';
import { ExpenseFlowService } from '../../../domains/store/expenses/expense-flow/expense-flow.service';
import {
  expenseBeforeOpeningText,
  openingDay,
} from '../../../domains/store/expenses/expense-flow/expense-opening.service';
import { toolErrorMessage, toolFailure } from '../tool-error-guide';
import { pageInfo } from '../tool-page';

/**
 * Familia expenses de Vex (paso 8 del plan vex-agent).
 *
 * Wrappers finos sobre `ExpensesService` (lecturas y registro) y
 * `ExpenseFlowService.approve` (aprobación, igual que el endpoint
 * `POST store/expenses/:id/approve`); sin SQL directo. El scope tenant lo
 * resuelven los servicios (StorePrismaService).
 *
 * Cadena: list_expenses/get_expense (lecturas habilitantes) →
 * approve_expense (solo desde `pending`). El handler re-verifica el estado:
 * el preview es proyección, no transacción.
 *
 * Permisos verificados en `expenses.controller.ts`.
 */

export interface ExpenseToolDeps {
  expensesService: ExpensesService;
  expenseFlowService: ExpenseFlowService;
}

const PERM_READ = 'store:expenses:read';
const PERM_CREATE = 'store:expenses:create';
const PERM_APPROVE = 'store:expenses:approve';

const EXPENSE_STATES = [
  'pending',
  'approved',
  'rejected',
  'paid',
  'cancelled',
  'refunded',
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
      return JSON.stringify(toolFailure(error, 'expenses'));
    }
  };

function previewError(
  target: string,
  message: string,
  domain = 'expenses',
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

function expenseLabel(e: Record<string, any>): string {
  const desc = typeof e.description === 'string' && e.description.trim()
    ? ` — ${e.description.trim().slice(0, 60)}`
    : '';
  return `gasto #${e.id}${desc}`;
}

function isDateOnly(value: unknown): value is string {
  return (
    typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())
  );
}

/** Fila corta de un gasto: lo que la persona necesita, sin correos ni notas. */
function expenseRow(e: Record<string, any>): Record<string, any> {
  const row: Record<string, any> = {};
  for (const key of [
    'id',
    'description',
    'amount',
    'currency',
    'state',
    'expense_date',
    'category_id',
  ]) {
    if (e?.[key] !== undefined) row[key] = e[key];
  }
  if (e?.expense_categories) {
    const { id, name } = e.expense_categories;
    row.expense_categories = { id, name };
  }
  for (const key of ['created_by_user', 'approved_by_user']) {
    if (e?.[key]) row[key] = personName(e[key]);
  }
  return row;
}

function personName(user: Record<string, any>): Record<string, any> {
  const { id, first_name, last_name } = user;
  return { id, first_name, last_name };
}

/** El gasto completo sin correos ni datos contables de la categoría. */
function expenseDetail(e: Record<string, any>): Record<string, any> {
  const detail = { ...e };
  if (e?.expense_categories) {
    const { id, name } = e.expense_categories;
    detail.expense_categories = { id, name };
  }
  for (const key of ['created_by_user', 'approved_by_user']) {
    if (e?.[key]) detail[key] = personName(e[key]);
  }
  return detail;
}

export function createExpenseTools(deps: ExpenseToolDeps): RegisteredTool[] {
  async function loadExpense(id: number): Promise<Record<string, any> | null> {
    try {
      const found = await deps.expensesService.findOne(id);
      return (found ?? null) as unknown as Record<string, any> | null;
    } catch {
      return null;
    }
  }

  return [
    // ─── list_expenses (READ) ────────────────────────────────────
    {
      name: 'list_expenses',
      version: '1',
      domain: 'expenses',
      readOnly: true,
      description:
        'Lista los gastos de la tienda y deja buscar por texto, estado, categoría y fechas. Úsala para «qué gastos hay pendientes» o «muéstrame los gastos de arriendo», y antes de proponer approve_expense. No la uses para sumar cuánto se gastó en un periodo (get_income_statement), para deudas con proveedores (list_payables) ni para cobros a clientes (list_receivables). No tiene requisitos. El ID de categoría para filtrar sale de las filas que devuelve; las categorías se administran en Gastos, botón Categorías. Devuelve por gasto su número, descripción, monto, estado, fecha y categoría, con el total que hay. Ejemplo: {"state":"pending","limit":20}.',
      parameters: {
        type: 'object',
        properties: {
          search: { type: 'string', description: 'Texto a buscar.' },
          state: {
            type: 'string',
            enum: [...EXPENSE_STATES],
            description: 'Estado del gasto.',
          },
          category_id: {
            type: 'number',
            description: 'ID de la categoría de gasto (sale de list_expense_categories).',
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
      handler: guard(async (args) => {
        const query: Record<string, any> = {
          page: clampPage(args.page),
          limit: clampLimit(args.limit),
        };
        if (typeof args.search === 'string' && args.search.trim()) {
          query.search = args.search.trim();
        }
        if (
          typeof args.state === 'string' &&
          (EXPENSE_STATES as readonly string[]).includes(args.state)
        ) {
          query.state = args.state;
        }
        if (args.category_id !== undefined) {
          const category_id = toPositiveInt(args.category_id);
          if (category_id === null) {
            return {
              error: `category_id inválido: ${String(args.category_id)}.`,
              next_step: 'Pasa el ID numérico de la categoría.',
            };
          }
          query.category_id = category_id;
        }
        if (args.date_from !== undefined) {
          if (!isDateOnly(args.date_from)) {
            return {
              error: `date_from inválido: ${String(args.date_from)}.`,
              next_step: 'Usa formato YYYY-MM-DD.',
            };
          }
          query.date_from = args.date_from;
        }
        if (args.date_to !== undefined) {
          if (!isDateOnly(args.date_to)) {
            return {
              error: `date_to inválido: ${String(args.date_to)}.`,
              next_step: 'Usa formato YYYY-MM-DD.',
            };
          }
          query.date_to = args.date_to;
        }
        const result: any = await deps.expensesService.findAll(query as any);
        const items: Record<string, any>[] = result?.data ?? [];
        const limit = Number(result?.meta?.limit) || query.limit;
        const total = Number(result?.meta?.total ?? items.length);
        return {
          data: items.map(expenseRow),
          meta: result?.meta,
          ...pageInfo({
            shown: items.length,
            total,
            offset: (query.page - 1) * limit,
            next: `page=${query.page + 1}`,
          }),
        };
      }),
    },

    // ─── get_expense (READ) ──────────────────────────────────────
    {
      name: 'get_expense',
      version: '1',
      domain: 'expenses',
      readOnly: true,
      description:
        'Muestra un gasto completo: estado, monto, categoría, fecha, notas y comprobante. Úsala para «cómo va ese gasto» y siempre antes de approve_expense. No la uses para buscar gastos (list_expenses) ni para deudas con proveedores (get_payable). Requiere el número del gasto, que sale de list_expenses. Devuelve el gasto con quién lo registró y quién lo aprobó, sin correos salvo que pidas el detalle.',
      parameters: {
        type: 'object',
        properties: {
          expense_id: { type: 'number', description: 'ID del gasto.' },
          detail: {
            type: 'boolean',
            description:
              'Incluye los correos de quien lo registró y aprobó y los datos completos de la categoría (por defecto no).',
          },
        },
        required: ['expense_id'],
      },
      requiredPermissions: [PERM_READ],
      handler: guard(async (args) => {
        const id = toPositiveInt(args.expense_id);
        if (id === null) {
          return {
            error: `expense_id inválido: ${String(args.expense_id)}.`,
            next_step: 'Pasa el ID numérico del gasto.',
          };
        }
        const found = (await deps.expensesService.findOne(
          id,
        )) as unknown as Record<string, any>;
        return args.detail === true ? found : expenseDetail(found);
      }),
    },

    // ─── create_expense (WRITE) ──────────────────────────────────
    {
      name: 'create_expense',
      version: '1',
      domain: 'expenses',
      description:
        'Registra un gasto que queda pendiente de aprobación. Úsala para «anota este gasto» o «pagué el arriendo». No la uses para aprobarlo (approve_expense) ni para deudas con proveedores, que nacen de las compras (list_payables). Requiere monto mayor que cero y fecha; la categoría es opcional pero debe existir, y si la tienda tiene un flujo de aprobación el gasto queda retenido hasta que lo aprueben. Devuelve el número del gasto y cómo quedó. Ejemplo: {"amount":250000,"expense_date":"2026-09-30","description":"Compra de insumos"}.',
      parameters: {
        type: 'object',
        properties: {
          amount: {
            type: 'number',
            description: 'Monto del gasto (mayor que cero).',
          },
          expense_date: {
            type: 'string',
            description: 'Fecha del gasto (YYYY-MM-DD).',
          },
          description: {
            type: 'string',
            description: 'Descripción del gasto (opcional).',
          },
          category_id: {
            type: 'number',
            description:
              'ID de la categoría (opcional; sale de list_expense_categories).',
          },
          currency: {
            type: 'string',
            description: 'Código de la moneda, como COP (opcional).',
          },
          notes: { type: 'string', description: 'Notas (opcional).' },
        },
        required: ['amount', 'expense_date'],
      },
      requiredPermissions: [PERM_CREATE],
      requiresConfirmation: true,
      preview: async (args) => {
        const amount = Number(args?.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
          return previewError(
            'Nuevo gasto',
            'El monto debe ser un número mayor que cero. Pide el valor del gasto.',
          );
        }
        if (!isDateOnly(args?.expense_date)) {
          return previewError(
            'Nuevo gasto',
            'La fecha del gasto debe tener el formato YYYY-MM-DD.',
          );
        }
        let category: { name: string } | undefined;
        if (args?.category_id !== undefined) {
          const categories: unknown =
            await deps.expensesService.findAllCategories();
          category = (categories as Array<{ id: number; name: string }>).find(
            (c) => c.id === Number(args.category_id),
          );
          if (!category) {
            return previewError(
              'Nuevo gasto',
              'La categoría elegida no existe. Elige otra (sale de list_expenses o de Gastos, botón Categorías) o deja el gasto sin categoría.',
            );
          }
        }
        const subject =
          typeof args?.description === 'string' && args.description.trim()
            ? args.description.trim().slice(0, 60)
            : 'gasto';
        return {
          status: 'ok',
          target: `Nuevo gasto — ${subject} ($${amount})`,
          changes: [
            { field: 'amount', label: 'Monto', from: null, to: amount },
            {
              field: 'expense_date',
              label: 'Fecha',
              from: null,
              to: args.expense_date,
            },
            {
              field: 'description',
              label: 'Descripción',
              from: null,
              to: args?.description ?? '—',
            },
            ...(category
              ? [
                  {
                    field: 'category_id',
                    label: 'Categoría',
                    from: null,
                    to: category.name,
                  },
                ]
              : []),
          ],
          message: 'El gasto queda pendiente; otro paso lo aprueba.',
          domain: 'expenses',
        };
      },
      handler: guard(async (args) => {
        const amount = Number(args?.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
          return {
            error: 'El monto debe ser un número mayor que cero.',
            next_step: 'Pasa el monto del gasto.',
          };
        }
        if (!isDateOnly(args?.expense_date)) {
          return {
            error: `expense_date inválido: ${String(args?.expense_date)}.`,
            next_step: 'Usa formato YYYY-MM-DD.',
          };
        }
        const dto: Record<string, any> = {
          amount,
          expense_date: args.expense_date,
        };
        if (args?.category_id !== undefined) {
          const category_id = toPositiveInt(args.category_id);
          if (category_id === null) {
            return {
              error: `category_id inválido: ${String(args.category_id)}.`,
              next_step: 'Pasa el ID numérico de la categoría u omítelo.',
            };
          }
          dto.category_id = category_id;
        }
        for (const key of ['description', 'currency', 'notes']) {
          if (args?.[key] !== undefined && args?.[key] !== null) {
            dto[key] = args[key];
          }
        }
        const created = await deps.expensesService.create(dto as any);
        const row = created as unknown as Record<string, any>;
        return {
          resumen: `${expenseLabel(row)} registrado por $${amount}.`,
          expense_id: row.id,
          resultado: expenseRow(row),
          ...(await readBack(
            () => deps.expensesService.findOne(row.id),
            (fresh: any) => ({
              estado: fresh.state,
              monto: Number(fresh.amount),
              fecha: fresh.expense_date ?? null,
              descripcion: fresh.description ?? null,
              categoria: fresh.expense_categories?.name ?? null,
            }),
            'get_expense',
          )),
        };
      }),
    },

    // ─── approve_expense (WRITE) ─────────────────────────────────
    {
      name: 'approve_expense',
      version: '1',
      domain: 'expenses',
      irreversible: true,
      description:
        'Aprueba un gasto pendiente y crea su asiento contable; no se puede deshacer. Úsala para «aprueba ese gasto». No la uses para registrar un gasto (create_expense) ni para pagar a un proveedor (pay_payable). Requiere que el gasto esté pendiente, confirmado antes con get_expense; si la tienda tiene un flujo de aprobación, solo envía la solicitud y el gasto sigue pendiente. Devuelve si quedó aprobado o pendiente y el monto.',
      parameters: {
        type: 'object',
        properties: {
          expense_id: {
            type: 'number',
            description: 'ID del gasto en pending.',
          },
          opening_cutoff: {
            type: 'string',
            description:
              'Corte de los saldos iniciales (AAAA-MM-DD). Solo si la tarjeta avisó que el gasto es anterior a ese corte y la persona respondió que sus saldos NO lo incluyen. Nunca la respondas tú.',
          },
        },
        required: ['expense_id'],
      },
      requiredPermissions: [PERM_APPROVE],
      requiresConfirmation: true,
      preview: async (args) => {
        const id = toPositiveInt(args?.expense_id);
        if (id === null) {
          return previewError(
            'Aprobar gasto',
            'El número del gasto no es válido: consíguelo con list_expenses.',
          );
        }
        const expense = await loadExpense(id);
        if (!expense) {
          return previewError(
            `Gasto #${id}`,
            'El gasto no existe o no es visible en esta tienda. Búscalo con list_expenses.',
          );
        }
        if (expense.state !== 'pending') {
          return previewError(
            expenseLabel(expense),
            `Solo se puede aprobar un gasto pendiente (pending); está en "${expense.state}". Revísalo con get_expense.`,
          );
        }
        const approval = await deps.expenseFlowService.previewApproval(id);
        if (approval.held) {
          return previewError(expenseLabel(expense), approval.held);
        }
        const cutoff = approval.opening_cutoff;
        if (cutoff && args?.opening_cutoff !== cutoff) {
          return previewError(
            expenseLabel(expense),
            `${expenseBeforeOpeningText(cutoff)} Pregúntale a la persona si sus saldos iniciales ya lo incluyen; no respondas por ella. Si dice que no, vuelve a proponerlo con opening_cutoff "${cutoff}".`,
          );
        }
        // Lo que la persona confirma con esta tarjeta, dicho en ella.
        const before = cutoff ? expenseBeforeOpeningText(cutoff) : null;
        const not_included = cutoff
          ? [
              {
                field: 'opening_cutoff',
                label: 'Saldos iniciales',
                from: null,
                to: `No incluyen este gasto (corte ${openingDay(cutoff)})`,
              },
            ]
          : [];
        if (approval.will_request) {
          return {
            status: 'warning',
            target: `Pedir aprobación de ${expenseLabel(expense)} ($${expense.amount})`,
            changes: [
              {
                field: 'approval_request',
                label: 'Solicitud de aprobación',
                from: null,
                to: 'enviada',
              },
              ...not_included,
            ],
            message:
              `${before ? `${before} ` : ''}` +
              'Un flujo de la tienda exige aprobación para este gasto: esto solo envía la solicitud. El gasto sigue pendiente hasta que la aprueben.',
            domain: 'expenses',
          };
        }
        return {
          status: before ? 'warning' : 'ok',
          target: `Aprobar ${expenseLabel(expense)} ($${expense.amount})`,
          changes: [
            {
              field: 'state',
              label: 'Estado',
              from: 'pending',
              to: 'approved',
            },
            ...not_included,
          ],
          ...(before ? { message: before } : {}),
          domain: 'expenses',
        };
      },
      handler: guard(async (args) => {
        const id = toPositiveInt(args?.expense_id);
        if (id === null) {
          return {
            error: 'El número del gasto no es válido.',
            next_step: 'Consíguelo con list_expenses.',
          };
        }
        const expense = await loadExpense(id);
        if (!expense) {
          return {
            error: `El gasto #${id} no existe.`,
            next_step: 'Elige un gasto existente con list_expenses.',
          };
        }
        if (expense.state !== 'pending') {
          return {
            error: `${expenseLabel(expense)} ya no está pendiente (está en "${expense.state}").`,
            next_step: 'Lee el estado actual con get_expense.',
          };
        }
        let approved: unknown;
        try {
          approved = await deps.expenseFlowService.approve(
            id,
            typeof args?.opening_cutoff === 'string'
              ? { opening_cutoff: args.opening_cutoff }
              : {},
          );
        } catch (error: any) {
          // El flujo de la tienda guardó la solicitud y retuvo el gasto: es lo que
          // la tarjeta prometió, no un fallo que haya que reintentar.
          if (error?.errorCode !== ErrorCodes.WORKFLOW_APPROVAL_PENDING.code) throw error;
          return {
            resumen: `Solicitud de aprobación enviada: ${expenseLabel(expense)} sigue pendiente hasta que la aprueben.`,
            expense_id: id,
            detalle: toolErrorMessage(error),
            nota: 'No la pidas otra vez.',
            ...(await readBack(
              () => deps.expensesService.findOne(id),
              (fresh: any) => ({ estado: fresh.state, monto: Number(fresh.amount) }),
              'get_expense',
            )),
          };
        }
        const row = approved as unknown as Record<string, any>;
        return {
          resumen: `${expenseLabel(row)} aprobado.`,
          expense_id: row.id ?? id,
          estado: row.state ?? 'approved',
          ...(row.accounting_warnings?.length && { nota: row.accounting_warnings.join(' ') }),
          ...(await readBack(
            () => deps.expensesService.findOne(id),
            (fresh: any) => ({ estado: fresh.state, monto: Number(fresh.amount) }),
            'get_expense',
          )),
        };
      }),
    },
  ];
}
