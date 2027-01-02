import {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import { AccountsReceivableService } from '../../../domains/store/accounts-receivable/accounts-receivable.service';
import { AccountsPayableService } from '../../../domains/store/accounts-payable/accounts-payable.service';
import {
  AR_PAYMENT_METHODS,
  AR_PAYMENT_METHOD_LABELS,
  type ArPaymentMethod,
} from '../../../domains/store/accounts-receivable/dto/register-ar-payment.dto';
import { toolErrorMessage, toolFailure } from '../tool-error-guide';
import { pageInfo } from '../tool-page';
import { withReadMany } from '../read-many';
import { readBack } from './read-back';

/**
 * Familia receivables-payables de Vex (paso 8 del plan vex-agent).
 *
 * Wrappers finos sobre `AccountsReceivableService` (cartera) y
 * `AccountsPayableService` (CxP); sin SQL directo. El scope tenant lo
 * resuelven los servicios (StorePrismaService).
 *
 * Cadena: list_receivables/get_receivable → collect_receivable (abono de
 * cartera) y list_payables/get_payable → pay_payable (pago a proveedor).
 * Los pagos re-verifican saldo y estado en el handler: el preview es
 * proyección, no transacción. El `user_id` del turno viaja como firmante
 * del pago, igual que `req.user.id` en los endpoints.
 *
 * Permisos verificados en `accounts-receivable.controller.ts` y
 * `accounts-payable.controller.ts`.
 */

export interface ReceivablesPayablesToolDeps {
  accountsReceivableService: AccountsReceivableService;
  accountsPayableService: AccountsPayableService;
}

const PERM_AR_READ = 'store:accounts_receivable:read';
const PERM_AR_PAYMENT = 'store:accounts_receivable:payment';
const PERM_AP_READ = 'store:accounts_payable:read';
const PERM_AP_PAYMENT = 'store:accounts_payable:payment';

const AR_STATUSES = ['open', 'partial', 'overdue', 'paid', 'written_off', 'cancelled'] as const;
const AR_METHOD_MISSING =
  'Falta el medio de pago: pregúntale a la persona si le pagaron en efectivo (cash), por transferencia (bank_transfer) o con cheque (check). No lo supongas.';

const arMethodOf = (value: unknown): ArPaymentMethod | null =>
  AR_PAYMENT_METHODS.find((method) => method === value) ?? null;

const PAYABLE_FINAL = ['paid', 'written_off', 'cancelled'] as const;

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
      return JSON.stringify(toolFailure(error, 'receivables-payables'));
    }
  };

function previewError(
  target: string,
  message: string,
  domain = 'receivables-payables',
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

function toPositiveInt(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

function isDateOnly(value: unknown): value is string {
  return (
    typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())
  );
}

function arLabel(ar: Record<string, any>): string {
  const who =
    ar.customer_name ?? ar.customer?.name ?? `cliente #${ar.customer_id ?? '?'}`;
  return `CxC #${ar.id} — ${who}`;
}

function apLabel(ap: Record<string, any>): string {
  const who =
    ap.supplier_name ?? ap.supplier?.name ?? `proveedor #${ap.supplier_id ?? '?'}`;
  return `CxP #${ap.id} — ${who}`;
}

/** Keeps the listed columns the record really has. */
function pick(
  row: Record<string, any>,
  keys: readonly string[],
): Record<string, any> {
  return Object.fromEntries(
    keys.filter((key) => row[key] !== undefined).map((key) => [key, row[key]]),
  );
}

const ACCOUNT_FIELDS = [
  'id',
  'document_number',
  'original_amount',
  'paid_amount',
  'balance',
  'currency',
  'status',
  'issue_date',
  'due_date',
  'days_overdue',
] as const;

function receivableRow(ar: Record<string, any>): Record<string, any> {
  return {
    ...pick(ar, [...ACCOUNT_FIELDS, 'customer_id', 'customer_name']),
    ...(ar.customer
      ? { customer: pick(ar.customer, ['id', 'name', 'phone']) }
      : {}),
  };
}

function payableRow(ap: Record<string, any>): Record<string, any> {
  const next = [...(ap.ap_payment_schedules ?? [])].sort(
    (a, b) =>
      new Date(a.scheduled_date).getTime() - new Date(b.scheduled_date).getTime(),
  )[0];
  return {
    ...pick(ap, [...ACCOUNT_FIELDS, 'supplier_id', 'supplier_name', 'priority']),
    ...(ap.supplier
      ? { supplier: pick(ap.supplier, ['id', 'name', 'tax_id', 'phone']) }
      : {}),
    ...(next
      ? { next_payment: pick(next, ['scheduled_date', 'amount', 'paid_amount']) }
      : {}),
  };
}

function paymentRow(payment: Record<string, any> | undefined) {
  return payment
    ? pick(payment, [
        'id',
        'amount',
        'payment_date',
        'payment_method',
        'reference',
      ])
    : undefined;
}

/**
 * El abono y la cuenta tal como quedaron. Sin el abono en lo guardado no se da
 * por comprobado.
 */
function readSavedPayment(
  read: () => Promise<unknown>,
  paymentsKey: 'ar_payments' | 'ap_payments',
  paymentId: unknown,
  howToCheck: string,
) {
  return readBack(
    async () => {
      const account = (await read()) as Record<string, any> | null;
      const payment = (account?.[paymentsKey] ?? []).find(
        (saved: any) => saved.id === paymentId,
      );
      return account && payment ? { account, payment } : null;
    },
    ({ account, payment }) => ({
      estado: account.status,
      pagado: account.paid_amount,
      saldo: account.balance,
      abono: paymentRow(payment),
    }),
    howToCheck,
  );
}

/** Page of a service list: chosen columns, the real total and how to go on. */
function pagedList(
  result: any,
  page: number,
  row: (item: Record<string, any>) => Record<string, any>,
): Record<string, any> {
  const items: Record<string, any>[] = result?.data ?? [];
  const limit = Number(result?.meta?.limit) || items.length;
  const total = Number(result?.meta?.total ?? items.length);
  return {
    data: items.map(row),
    meta: result?.meta,
    ...pageInfo({
      shown: items.length,
      total,
      offset: (page - 1) * limit,
      next: `page=${page + 1}`,
    }),
  };
}

function withoutContact(ar: Record<string, any>): Record<string, any> {
  if (!ar?.customer) return ar;
  const { email: _email, address: _address, ...customer } = ar.customer;
  return { ...ar, customer };
}

function withoutBankData(ap: Record<string, any>): Record<string, any> {
  if (!ap?.supplier) return ap;
  const {
    bank_name: _bank,
    bank_account_number: _account,
    bank_account_type: _type,
    email: _email,
    ...supplier
  } = ap.supplier;
  return { ...ap, supplier };
}

export function createReceivablesPayablesTools(
  deps: ReceivablesPayablesToolDeps,
): RegisteredTool[] {
  return withReadMany([
    // ─── list_receivables (READ) ─────────────────────────────────
    {
      name: 'list_receivables',
      version: '1',
      domain: 'receivables-payables',
      readOnly: true,
      description:
        'Lista lo que los clientes le deben a la tienda (cuentas por cobrar), ordenado por fecha de vencimiento. Úsala para «quién me debe» o «cuánto me debe Juan». No la uses para ver la cartera agrupada por días de atraso (get_receivables_aging) ni para lo que la tienda debe a proveedores (list_payables). No tiene requisitos. Las fechas desde y hasta filtran por vencimiento. Devuelve por cuenta el cliente, el documento, el valor, lo abonado, el saldo, el estado y el vencimiento, con el total que hay. Ejemplo: {"status":"overdue","limit":20}.',
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: [...AR_STATUSES],
            description:
              'Estado: open (abierta), partial (abonada), overdue (vencida), paid (pagada), written_off (castigada) o cancelled (cancelada).',
          },
          customer_id: { type: 'number', description: 'Número del cliente.' },
          search: { type: 'string', description: 'Nombre, documento o número de cuenta a buscar.' },
          date_from: { type: 'string', description: 'Vence desde (YYYY-MM-DD).' },
          date_to: { type: 'string', description: 'Vence hasta (YYYY-MM-DD).' },
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description: 'Filas por página (por defecto 20, máx 100).',
          },
        },
      },
      requiredPermissions: [PERM_AR_READ],
      handler: guard(async (args) => {
        const query: Record<string, any> = {
          page: clampPage(args.page),
          limit: clampLimit(args.limit),
        };
        if (
          typeof args.status === 'string' &&
          (AR_STATUSES as readonly string[]).includes(args.status)
        ) {
          query.status = args.status;
        }
        if (args.customer_id !== undefined) {
          const customer_id = toPositiveInt(args.customer_id);
          if (customer_id === null) {
            return {
              error: `customer_id inválido: ${String(args.customer_id)}.`,
              next_step: 'Pasa el ID numérico del cliente.',
            };
          }
          query.customer_id = customer_id;
        }
        if (typeof args.search === 'string' && args.search.trim()) {
          query.search = args.search.trim();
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
        const result = await deps.accountsReceivableService.findAll(
          query as any,
        );
        return pagedList(result, query.page, receivableRow);
      }),
    },

    // ─── get_receivable (READ) ───────────────────────────────────
    {
      name: 'get_receivable',
      version: '1',
      domain: 'receivables-payables',
      readOnly: true,
      description:
        'Muestra el detalle de una cuenta por cobrar: saldo, estado, vencimiento, abonos y acuerdos de pago. Úsala para «cuánto me ha abonado Juan» o antes de registrar un abono. No la uses para ver todas las cuentas de un cliente (get_customer_statement) ni para lo que debes a un proveedor (get_payable). No tiene requisitos. Devuelve la cuenta con el nombre, documento y teléfono del cliente; con detail:true agrega su correo y dirección.',
      parameters: {
        type: 'object',
        properties: {
          receivable_id: {
            type: 'number',
            description: 'Número de la cuenta por cobrar.',
          },
          detail: {
            type: 'boolean',
            description: 'Agrega el correo y la dirección del cliente (por defecto false).',
          },
        },
        required: ['receivable_id'],
      },
      requiredPermissions: [PERM_AR_READ],
      handler: guard(async (args) => {
        const id = toPositiveInt(args.receivable_id);
        if (id === null) {
          return {
            error: `receivable_id inválido: ${String(args.receivable_id)}.`,
            next_step: 'Pasa el ID numérico de la cuenta.',
          };
        }
        const found = (await deps.accountsReceivableService.findOne(
          id,
        )) as unknown as Record<string, any>;
        return args.detail === true ? found : withoutContact(found);
      }),
    },

    // ─── collect_receivable (WRITE) ──────────────────────────────
    {
      name: 'collect_receivable',
      version: '1',
      domain: 'receivables-payables',
      description:
        'Registra un abono o el pago total de una cuenta por cobrar. Úsala para «Juan me abonó 50 mil» o «ya me pagaron esa cuenta»; antes confirma saldo y estado con get_receivable. No la uses para pagar a un proveedor (pay_payable) ni para castigar una deuda incobrable (write_off_receivable). Requiere que la cuenta no esté pagada ni castigada, que el monto no pase del saldo, que la venta de origen no esté anulada ni reembolsada y, si la tienda maneja caja, tu caja abierta. Si la persona no dijo por dónde entró el dinero, pregúntaselo antes de proponer. Devuelve el abono registrado y cómo quedó la cuenta.',
      parameters: {
        type: 'object',
        properties: {
          receivable_id: {
            type: 'number',
            description: 'Número de la cuenta por cobrar.',
          },
          amount: {
            type: 'number',
            description: 'Monto del abono (mayor que cero, <= saldo).',
          },
          payment_method: {
            type: 'string',
            enum: [...AR_PAYMENT_METHODS],
            description:
              'Por dónde entró el dinero: cash (efectivo), bank_transfer (transferencia, consignación, tarjeta, Nequi, Daviplata o Bre-B) o check (cheque). Pregúntalo, no lo supongas.',
          },
          reference: { type: 'string', description: 'Referencia (opcional).' },
          notes: { type: 'string', description: 'Notas (opcional).' },
        },
        required: ['receivable_id', 'amount', 'payment_method'],
      },
      requiredPermissions: [PERM_AR_PAYMENT],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      irreversible: true,
      preview: async (args) => {
        const id = toPositiveInt(args?.receivable_id);
        if (id === null) {
          return previewError(
            'Cobrar cartera',
            'receivable_id inválido: consíguelo con list_receivables.',
          );
        }
        const amount = Number(args?.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
          return previewError(
            'Cobrar cartera',
            'El monto (amount) debe ser un número mayor que cero: pide el valor a la persona.',
          );
        }
        const method = arMethodOf(args?.payment_method);
        if (!method) return previewError('Cobrar cartera', AR_METHOD_MISSING);
        let ar: Record<string, any> | null;
        try {
          ar = (await deps.accountsReceivableService.findOne(
            id,
          )) as unknown as Record<string, any>;
        } catch (error: any) {
          return previewError(
            `CxC #${id}`,
            `No se pudo leer la cuenta: ${toolErrorMessage(error)}. Búscala con list_receivables.`,
          );
        }
        if (!ar) {
          return previewError(
            `CxC #${id}`,
            'La cuenta no existe o no es visible en esta tienda. Búscala con list_receivables.',
          );
        }
        if ((PAYABLE_FINAL as readonly string[]).includes(ar.status)) {
          return previewError(
            arLabel(ar),
            `La cuenta ya está en "${ar.status}": no recibe más abonos. Elige otra con list_receivables.`,
          );
        }
        const balance = Number(ar.balance);
        if (Number.isFinite(balance) && amount > balance) {
          return previewError(
            arLabel(ar),
            `El abono ($${amount}) excede el saldo pendiente ($${balance}). Ajusta el monto al saldo.`,
          );
        }
        return {
          status: 'ok',
          target: `Abonar $${amount} a ${arLabel(ar)}`,
          changes: [
            {
              field: 'balance',
              label: 'Saldo',
              from: Number.isFinite(balance) ? balance : 'actual',
              to: Number.isFinite(balance) ? balance - amount : 'menor',
            },
            { field: 'amount', label: 'Abono', from: null, to: amount },
            {
              field: 'payment_method',
              label: 'Medio de pago',
              from: null,
              to: AR_PAYMENT_METHOD_LABELS[method],
            },
          ],
          domain: 'receivables-payables',
        };
      },
      handler: guard(async (args, context) => {
        const id = toPositiveInt(args?.receivable_id);
        if (id === null) {
          return {
            error: 'receivable_id inválido.',
            next_step: 'Consíguelo con list_receivables.',
          };
        }
        const amount = Number(args?.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
          return {
            error: 'amount debe ser mayor que cero.',
            next_step: 'Pasa el monto del abono.',
          };
        }
        const method = arMethodOf(args?.payment_method);
        if (!method) {
          return {
            error: 'Falta el medio de pago del abono.',
            next_step: AR_METHOD_MISSING,
          };
        }
        if (!context.user_id) {
          return {
            error: 'Sin usuario en contexto: el pago necesita firmante.',
            next_step: 'Reintenta desde una sesión autenticada.',
          };
        }
        const ar = (await deps.accountsReceivableService.findOne(
          id,
        )) as unknown as Record<string, any>;
        if (!ar) {
          return {
            error: `La CxC #${id} no existe.`,
            next_step: 'Elige una cuenta existente con list_receivables.',
          };
        }
        if ((PAYABLE_FINAL as readonly string[]).includes(ar.status)) {
          return {
            error: `${arLabel(ar)} ya está en "${ar.status}".`,
            next_step: 'Lee el estado actual con get_receivable.',
          };
        }
        const balance = Number(ar.balance);
        if (Number.isFinite(balance) && amount > balance) {
          return {
            error: `El abono ($${amount}) excede el saldo pendiente ($${balance}).`,
            next_step: 'Ajusta el monto al saldo con get_receivable.',
          };
        }
        const dto: Record<string, any> = { amount, payment_method: method };
        for (const key of ['reference', 'notes']) {
          if (typeof args?.[key] === 'string' && args[key].trim()) {
            dto[key] = args[key].trim();
          }
        }
        const paid = await deps.accountsReceivableService.registerPayment(
          id,
          dto as any,
          context.user_id,
        );
        const row = paid as unknown as Record<string, any>;
        return {
          resumen: `Abono $${amount} registrado en ${arLabel(ar)}.`,
          receivable_id: id,
          // Solo una cartera de venta apunta a una orden: su ticket sale si quedó saldada. El abono no factura.
          ...((ar.source_type === 'credit_sale' || ar.source_type === 'order') &&
            ar.source_id && { ticket_cobro: { order_id: Number(ar.source_id), invoice: false } }),
          resultado: {
            payment: paymentRow(row?.payment),
            account: row?.ar ? receivableRow(row.ar) : undefined,
          },
          ...(await readSavedPayment(
            () => deps.accountsReceivableService.findOne(id),
            'ar_payments',
            row?.payment?.id,
            'get_receivable',
          )),
        };
      }),
    },

    // ─── list_payables (READ) ────────────────────────────────────
    {
      name: 'list_payables',
      version: '1',
      domain: 'receivables-payables',
      readOnly: true,
      description:
        'Lista lo que la tienda debe a sus proveedores (cuentas por pagar), ordenado por fecha de vencimiento. Úsala para «qué le debo a los proveedores» o «qué facturas se me vencen». No la uses para lo que los clientes te deben (list_receivables) ni para gastos (list_expenses). No tiene requisitos. Las fechas desde y hasta filtran por vencimiento. Devuelve por cuenta el proveedor, el documento, el valor, lo pagado, el saldo, el estado, el vencimiento y la próxima cuota programada, con el total que hay. Ejemplo: {"status":"open","limit":20}.',
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: [...AR_STATUSES],
            description:
              'Estado: open (abierta), partial (abonada), overdue (vencida), paid (pagada), written_off (castigada) o cancelled (cancelada).',
          },
          supplier_id: { type: 'number', description: 'Número del proveedor.' },
          search: { type: 'string', description: 'Nombre, documento o número de cuenta a buscar.' },
          date_from: { type: 'string', description: 'Vence desde (YYYY-MM-DD).' },
          date_to: { type: 'string', description: 'Vence hasta (YYYY-MM-DD).' },
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description: 'Filas por página (por defecto 20, máx 100).',
          },
        },
      },
      requiredPermissions: [PERM_AP_READ],
      handler: guard(async (args) => {
        const query: Record<string, any> = {
          page: clampPage(args.page),
          limit: clampLimit(args.limit),
        };
        if (
          typeof args.status === 'string' &&
          (AR_STATUSES as readonly string[]).includes(args.status)
        ) {
          query.status = args.status;
        }
        if (args.supplier_id !== undefined) {
          const supplier_id = toPositiveInt(args.supplier_id);
          if (supplier_id === null) {
            return {
              error: `supplier_id inválido: ${String(args.supplier_id)}.`,
              next_step: 'Pasa el ID numérico del proveedor.',
            };
          }
          query.supplier_id = supplier_id;
        }
        if (typeof args.search === 'string' && args.search.trim()) {
          query.search = args.search.trim();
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
        const result = await deps.accountsPayableService.findAll(query as any);
        return pagedList(result, query.page, payableRow);
      }),
    },

    // ─── get_payable (READ) ──────────────────────────────────────
    {
      name: 'get_payable',
      version: '1',
      domain: 'receivables-payables',
      readOnly: true,
      description:
        'Muestra el detalle de una cuenta por pagar: saldo, estado, vencimiento, pagos hechos y cuotas programadas. Úsala para «cuánto le debemos a este proveedor» o antes de registrar un pago. No la uses para lo que un cliente te debe (get_receivable) ni para ver la orden de compra (get_purchase_order). No tiene requisitos. Devuelve la cuenta con el proveedor, sus pagos y cuotas; con detail:true agrega los datos bancarios del proveedor.',
      parameters: {
        type: 'object',
        properties: {
          payable_id: {
            type: 'number',
            description: 'Número de la cuenta por pagar.',
          },
          detail: {
            type: 'boolean',
            description: 'Agrega los datos bancarios del proveedor (por defecto false).',
          },
        },
        required: ['payable_id'],
      },
      requiredPermissions: [PERM_AP_READ],
      handler: guard(async (args) => {
        const id = toPositiveInt(args.payable_id);
        if (id === null) {
          return {
            error: `payable_id inválido: ${String(args.payable_id)}.`,
            next_step: 'Pasa el ID numérico de la cuenta.',
          };
        }
        const found = (await deps.accountsPayableService.findOne(
          id,
        )) as unknown as Record<string, any>;
        return args.detail === true ? found : withoutBankData(found);
      }),
    },

    // ─── pay_payable (WRITE) ─────────────────────────────────────
    {
      name: 'pay_payable',
      version: '1',
      domain: 'receivables-payables',
      description:
        'Registra un pago a un proveedor sobre una cuenta por pagar. Úsala para «ya le pagué a la distribuidora» o «abona 200 mil a esa factura»; antes confirma saldo y estado con get_payable. No la uses para cobrar a un cliente (collect_receivable) ni para registrar un gasto suelto (create_expense). Requiere que la cuenta no esté pagada ni castigada y que el monto no pase del saldo; si los pagos a proveedores necesitan aprobación, queda bloqueado hasta que la aprueben. Devuelve el pago registrado y cómo quedó la cuenta.',
      parameters: {
        type: 'object',
        properties: {
          payable_id: {
            type: 'number',
            description: 'Número de la cuenta por pagar.',
          },
          amount: {
            type: 'number',
            description: 'Monto del pago (mayor que cero, <= saldo).',
          },
          payment_method: {
            type: 'string',
            description: 'Medio de pago: cash, bank_transfer o check.',
          },
          reference: { type: 'string', description: 'Referencia (opcional).' },
          notes: { type: 'string', description: 'Notas (opcional).' },
        },
        required: ['payable_id', 'amount', 'payment_method'],
      },
      requiredPermissions: [PERM_AP_PAYMENT],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      irreversible: true,
      preview: async (args) => {
        const id = toPositiveInt(args?.payable_id);
        if (id === null) {
          return previewError(
            'Pagar proveedor',
            'payable_id inválido: consíguelo con list_payables.',
          );
        }
        const amount = Number(args?.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
          return previewError(
            'Pagar proveedor',
            'El monto (amount) debe ser un número mayor que cero: pide el valor a la persona.',
          );
        }
        if (
          typeof args?.payment_method !== 'string' ||
          !args.payment_method.trim()
        ) {
          return previewError(
            'Pagar proveedor',
            'Falta el medio de pago (payment_method): pregunta si fue cash, bank_transfer o check.',
          );
        }
        let ap: Record<string, any> | null;
        try {
          ap = (await deps.accountsPayableService.findOne(
            id,
          )) as unknown as Record<string, any>;
        } catch (error: any) {
          return previewError(
            `CxP #${id}`,
            `No se pudo leer la cuenta: ${toolErrorMessage(error)}. Búscala con list_payables.`,
          );
        }
        if (!ap) {
          return previewError(
            `CxP #${id}`,
            'La cuenta no existe o no es visible en esta tienda. Búscala con list_payables.',
          );
        }
        if ((PAYABLE_FINAL as readonly string[]).includes(ap.status)) {
          return previewError(
            apLabel(ap),
            `La cuenta ya está en "${ap.status}": no recibe más pagos. Elige otra con list_payables.`,
          );
        }
        const balance = Number(ap.balance);
        if (Number.isFinite(balance) && amount > balance) {
          return previewError(
            apLabel(ap),
            `El pago ($${amount}) excede el saldo pendiente ($${balance}). Ajusta el monto al saldo.`,
          );
        }
        return {
          status: 'warning',
          target: `Pagar $${amount} en ${apLabel(ap)} vía ${args.payment_method.trim()}`,
          changes: [
            {
              field: 'balance',
              label: 'Saldo',
              from: Number.isFinite(balance) ? balance : 'actual',
              to: Number.isFinite(balance) ? balance - amount : 'menor',
            },
            { field: 'amount', label: 'Pago', from: null, to: amount },
          ],
          message: 'El dinero sale de la tienda; verifica el saldo antes.',
          domain: 'receivables-payables',
        };
      },
      handler: guard(async (args, context) => {
        const id = toPositiveInt(args?.payable_id);
        if (id === null) {
          return {
            error: 'payable_id inválido.',
            next_step: 'Consíguelo con list_payables.',
          };
        }
        const amount = Number(args?.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
          return {
            error: 'amount debe ser mayor que cero.',
            next_step: 'Pasa el monto del pago.',
          };
        }
        if (
          typeof args?.payment_method !== 'string' ||
          !args.payment_method.trim()
        ) {
          return {
            error: 'payment_method es obligatorio.',
            next_step: 'Usa cash, bank_transfer o check.',
          };
        }
        if (!context.user_id) {
          return {
            error: 'Sin usuario en contexto: el pago necesita firmante.',
            next_step: 'Reintenta desde una sesión autenticada.',
          };
        }
        const ap = (await deps.accountsPayableService.findOne(
          id,
        )) as unknown as Record<string, any>;
        if (!ap) {
          return {
            error: `La CxP #${id} no existe.`,
            next_step: 'Elige una cuenta existente con list_payables.',
          };
        }
        if ((PAYABLE_FINAL as readonly string[]).includes(ap.status)) {
          return {
            error: `${apLabel(ap)} ya está en "${ap.status}".`,
            next_step: 'Lee el estado actual con get_payable.',
          };
        }
        const balance = Number(ap.balance);
        if (Number.isFinite(balance) && amount > balance) {
          return {
            error: `El pago ($${amount}) excede el saldo pendiente ($${balance}).`,
            next_step: 'Ajusta el monto al saldo con get_payable.',
          };
        }
        const dto: Record<string, any> = {
          amount,
          payment_method: args.payment_method.trim(),
        };
        for (const key of ['reference', 'notes']) {
          if (typeof args?.[key] === 'string' && args[key].trim()) {
            dto[key] = args[key].trim();
          }
        }
        const paid = await deps.accountsPayableService.registerPayment(
          id,
          dto as any,
          context.user_id,
        );
        const row = paid as unknown as Record<string, any>;
        return {
          resumen: `Pago $${amount} registrado en ${apLabel(ap)}.`,
          payable_id: id,
          resultado: {
            payment: paymentRow(row?.payment),
            account: row?.ap ? payableRow(row.ap) : undefined,
            withholding_amount: row?.withholding_amount,
          },
          ...(await readSavedPayment(
            () => deps.accountsPayableService.findOne(id),
            'ap_payments',
            row?.payment?.id,
            'get_payable',
          )),
        };
      }),
    },
  ]);
}
