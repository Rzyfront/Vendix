import { randomUUID } from 'node:crypto';
import type {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import type { AccountsReceivableService } from '../../../domains/store/accounts-receivable/accounts-receivable.service';
import {
  AR_AGING_BUCKETS,
  arAgingBucketKey,
  arAgingDaysOverdue,
  type ArAgingBucketKey,
  type ArAgingDetailRow,
  type ArAgingService,
} from '../../../domains/store/accounts-receivable/services/ar-aging.service';
import {
  buildPaymentAgreementSchedule,
  type PaymentAgreementService,
} from '../../../domains/store/accounts-receivable/services/payment-agreement.service';
import type { CustomersService } from '../../../domains/store/customers/customers.service';
import type { S3Service } from '../../../common/services/s3.service';
import { buildReportBuffer } from '../../../common/reports/report-builder';
import type { ReportColumn } from '../../../common/reports/report-column.types';
import { buildReportFilename } from '../../../common/reports/report-response.util';
import {
  DEFAULT_STORE_TIMEZONE,
  localDateString,
} from '../../../common/utils/store-timezone.util';
import { toolFailure } from '../tool-error-guide';
import { readBack } from './read-back';

/**
 * FV4 · TV4 (R1, R14 · RV1.1) — Vex en cartera.
 *
 *  - `get_receivables_aging` (N0): cartera por edades. Los totales son los de
 *    la pantalla (`ArAgingService.getAgingReport`); el detalle por cliente usa
 *    las mismas reglas (`getAgingDetail`: mismos estados, días y cortes).
 *  - `get_customer_statement` (N0): estado de cuenta de un cliente: cada
 *    cuenta con sus abonos y acuerdos, y su cartera por edades.
 *  - `export_receivables_report` (N0, exportación): XLSX sin tarjeta, con las
 *    edades de la pantalla, el detalle por cuenta y la hoja «Filtros». Si el
 *    detalle no cuadra con la pantalla, se rechaza en vez de entregar otro total.
 *  - `update_customer_collection_profile` (N1, `standard`, reversible): correo
 *    y teléfono de cobro del cliente, con el servicio de la pantalla de
 *    clientes. Se corrige volviendo a editar; como todo el dominio de cartera
 *    reconfirma (`IRREVERSIBLE_DOMAINS`), va con su propia tarjeta.
 *  - `create_payment_agreement` (`standard`, de a una): cuotas, fechas y
 *    montos de `buildPaymentAgreementSchedule`, los mismos que guarda el
 *    servicio, antes de confirmar.
 *  - `write_off_receivable` (N2, `standard`, irreversible): castigar cartera
 *    muestra el saldo antes y después y exige motivo. Nunca en un lote.
 *
 * Sin cupo de crédito (R14): ninguna herramienta lo consulta ni lo cambia.
 * Lo que se muestra al usuario va con nombres y números de documento, nunca
 * ids internos (DT-68); los ids solo viajan para encadenar herramientas.
 */

export interface ReceivablesVexToolDeps {
  accountsReceivableService: Pick<
    AccountsReceivableService,
    'findAll' | 'findOne' | 'writeOff'
  >;
  agingService: Pick<ArAgingService, 'getAgingReport' | 'getAgingDetail'>;
  agreementService: Pick<PaymentAgreementService, 'create' | 'findByAr'>;
  customersService: Pick<CustomersService, 'findOne' | 'update'>;
  s3: Pick<S3Service, 'uploadFile' | 'getPresignedUrl'>;
  /** Zona horaria de la tienda (fallback America/Bogota). */
  storeTimezone: (store_id: number | undefined) => Promise<string>;
}

const PERM_AR_READ = 'store:accounts_receivable:read';
const PERM_AR_AGREEMENT = 'store:accounts_receivable:agreement';
const PERM_AR_WRITE_OFF = 'store:accounts_receivable:write_off';
const PERM_CUSTOMERS_READ = 'store:customers:read';
const PERM_CUSTOMERS_UPDATE = 'store:customers:update';

const DOMAIN = 'receivables-payables';
const OPEN_STATUSES = ['open', 'partial', 'overdue'];
const LINK_TTL_SECONDS = 900;
const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
/** Páginas del listado de la pantalla (su DTO acepta hasta 100). */
const STATEMENT_PAGE_SIZE = 100;
/** Tope del estado de cuenta: más cuentas se piden exportadas. */
const STATEMENT_MAX_ROWS = 500;
const DEFAULT_TOP_CUSTOMERS = 20;
const MAX_TOP_CUSTOMERS = 100;
/** Cuotas que una tarjeta de confirmación puede mostrar completas. */
export const AGREEMENT_MAX_INSTALLMENTS = 60;
/** `payment_agreements.interest_rate` es Decimal(5,4): menos de 10. */
const AGREEMENT_MAX_INTEREST = 9.9999;
const MIN_REASON_LENGTH = 5;

/** Mismos nombres de la pantalla de cartera. */
const AR_STATUS_LABELS: Record<string, string> = {
  open: 'Abierta',
  partial: 'Parcial',
  overdue: 'Vencida',
  paid: 'Pagada',
  written_off: 'Castigada',
  cancelled: 'Cancelada',
};
const AGREEMENT_STATE_LABELS: Record<string, string> = {
  active: 'Activo',
  completed: 'Cumplido',
  defaulted: 'Incumplido',
  cancelled: 'Cancelado',
};
const INSTALLMENT_STATE_LABELS: Record<string, string> = {
  pending: 'Pendiente',
  partial: 'Parcial',
  paid: 'Pagada',
  overdue: 'Vencida',
};
const BUCKET_LABELS = Object.fromEntries(
  AR_AGING_BUCKETS.map((bucket) => [bucket.key, bucket.label]),
) as Record<ArAgingBucketKey, string>;

const SCOPE_NOTE =
  'Los ids son solo para encadenar herramientas: nunca los muestres; nombra al cliente y el número de documento.';
const DELIVERY_NOTE =
  'Muestra el archivo con vex_render_file pasando s3_key y filename, que es el file_name de aquí (nunca download_url: vence en 15 minutos). No describas cifras que no leíste; los totales de arriba son los del archivo.';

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
      return JSON.stringify(toolFailure(error, DOMAIN));
    }
  };

function previewError(target: string, message: string): ToolPreview {
  return { status: 'error', target, changes: [], message, domain: DOMAIN };
}

function toPositiveInt(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : undefined;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (value: unknown) => round2(Number(value ?? 0) || 0);

/** Fechas de cartera: columnas `@db.Date` (medianoche UTC del día). */
const isoDay = (value: unknown): string | null => {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
};

/** Pesos legibles en la tarjeta («$ 1.250.000» o «$ 1.250.000,5»). */
export function money(value: unknown): string {
  return `$ ${num(value).toLocaleString('es-CO', { maximumFractionDigits: 2 })}`;
}

/**
 * Fecha de corte: el día civil de `now` en la zona de la tienda, no en UTC
 * (en Bogotá, después de las 19:00 UTC ya es «mañana»). Zona inválida → la
 * de la plataforma.
 */
function storeDayIn(now: Date, tz: string): string {
  try {
    return localDateString(now, tz);
  } catch {
    return localDateString(now, DEFAULT_STORE_TIMEZONE);
  }
}

async function storeDay(
  deps: Pick<ReceivablesVexToolDeps, 'storeTimezone'>,
  store_id: number | undefined,
  now: Date,
): Promise<string> {
  const tz = await deps
    .storeTimezone(store_id)
    .catch(() => DEFAULT_STORE_TIMEZONE);
  return storeDayIn(now, tz);
}

function localNow(tz: string): string {
  try {
    return new Intl.DateTimeFormat('es-CO', {
      timeZone: tz,
      dateStyle: 'short',
      timeStyle: 'short',
    }).format(new Date());
  } catch {
    return new Date().toISOString();
  }
}

/** Minúsculas y sin tildes, para comparar nombres. */
function normalizeName(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** «la cuenta FV-1045 de Ana Ruiz» (sin id): número de documento o fecha. */
function receivableLabel(ar: Record<string, any>): string {
  const who = ar.customer?.name || ar.customer_name || 'cliente sin nombre';
  const doc = cleanString(ar.document_number);
  if (doc) return `la cuenta ${doc} de ${who}`;
  const issued = isoDay(ar.issue_date);
  return `la cuenta del ${issued ?? 'sin fecha'} de ${who}`;
}

/** Edades vacías, en el orden de la pantalla. */
function emptyBuckets(): Record<ArAgingBucketKey, number> {
  return Object.fromEntries(AR_AGING_BUCKETS.map((b) => [b.key, 0])) as Record<
    ArAgingBucketKey,
    number
  >;
}

function presentBuckets(values: Record<string, unknown>) {
  return AR_AGING_BUCKETS.map((bucket) => ({
    range: bucket.label,
    amount: num(values?.[bucket.key]),
  }));
}

export function createReceivablesVexTools(
  deps: ReceivablesVexToolDeps,
): RegisteredTool[] {
  async function readReceivable(
    id: number,
  ): Promise<Record<string, any> | null> {
    try {
      return (await deps.accountsReceivableService.findOne(
        id,
      )) as unknown as Record<string, any>;
    } catch {
      return null;
    }
  }

  /** Todas las cuentas del cliente, con el listado de la pantalla. */
  async function customerReceivables(customer_id: number) {
    const rows: Record<string, any>[] = [];
    for (let page = 1; ; page++) {
      const result = await deps.accountsReceivableService.findAll({
        customer_id,
        page,
        limit: STATEMENT_PAGE_SIZE,
        sort_by: 'issue_date',
        sort_order: 'asc',
      } as any);
      rows.push(...((result?.data ?? []) as Record<string, any>[]));
      const total = Number(result?.meta?.total ?? rows.length);
      if (rows.length > STATEMENT_MAX_ROWS)
        return { rows, total, capped: true };
      if (rows.length >= total || !result?.data?.length) {
        return { rows, total, capped: false };
      }
    }
  }

  /** Cliente por id o por nombre, solo entre los que tienen cartera. */
  async function resolveCustomer(
    args: Record<string, any>,
  ): Promise<
    | { ok: true; customer_id: number }
    | { ok: false; result: Record<string, any> }
  > {
    const id = toPositiveInt(args.customer_id);
    if (id !== null) return { ok: true, customer_id: id };
    const name = cleanString(args.customer_name);
    if (!name) {
      return {
        ok: false,
        result: {
          error: 'Falta el cliente.',
          next_step:
            'Pide el nombre del cliente o búscalo con list_receivables.',
        },
      };
    }
    // El buscador de la pantalla compara nombre y apellido por separado: se
    // busca por la primera palabra y se exigen todas en el nombre completo.
    const tokens = normalizeName(name).split(' ').filter(Boolean);
    const found = await deps.accountsReceivableService.findAll({
      search: name.split(/\s+/)[0],
      page: 1,
      limit: STATEMENT_PAGE_SIZE,
    } as any);
    const customers = new Map<number, string>();
    for (const row of (found?.data ?? []) as Record<string, any>[]) {
      const full = normalizeName(row.customer?.name ?? '');
      if (row.customer_id && tokens.every((token) => full.includes(token))) {
        customers.set(
          row.customer_id,
          row.customer?.name || 'Cliente sin nombre',
        );
      }
    }
    if (customers.size === 1) {
      return { ok: true, customer_id: [...customers.keys()][0] };
    }
    if (customers.size === 0) {
      return {
        ok: false,
        result: {
          error: `No hay cartera de un cliente que coincida con «${name}» en esta tienda.`,
          next_step: 'Confirma el nombre con la persona.',
        },
      };
    }
    return {
      ok: false,
      result: {
        error: `Hay ${customers.size} clientes con cartera que coinciden con «${name}».`,
        candidates: [...customers.entries()].map(([customer_id, customer]) => ({
          customer,
          customer_id,
        })),
        next_step:
          'Pregunta cuál es (por su nombre completo) y vuelve a llamar con su customer_id.',
        note: SCOPE_NOTE,
      },
    };
  }

  async function uploadWorkbook(
    buffer: Buffer,
    base: string,
    tz: string,
    context: ToolExecutionContext,
  ) {
    const file_name = buildReportFilename(base, { tz });
    const key = `vex-exports/stores/${context.store_id ?? 0}/${randomUUID()}-${file_name}`;
    await deps.s3.uploadFile(buffer, key, XLSX_MIME);
    const download_url = await deps.s3.getPresignedUrl(key, LINK_TTL_SECONDS, {
      downloadName: file_name,
    });
    return { file_name, s3_key: key, download_url };
  }

  // ─── Plan del acuerdo de pago (vista previa y aplicación) ──────────
  type AgreementPlan =
    | { ok: false; message: string }
    | {
        ok: true;
        ar: Record<string, any>;
        label: string;
        dto: {
          num_installments: number;
          interest_rate: number;
          start_date: string;
          notes?: string;
        };
        schedule: ReturnType<typeof buildPaymentAgreementSchedule>;
        balance: number;
        active_agreements: string[];
      };

  async function planAgreement(
    args: Record<string, any>,
  ): Promise<AgreementPlan> {
    const id = toPositiveInt(args.receivable_id);
    if (id === null) {
      return {
        ok: false,
        message:
          'Falta la cuenta por cobrar: búscala con get_customer_statement o list_receivables.',
      };
    }
    const installments = Number(args.num_installments);
    if (
      !Number.isInteger(installments) ||
      installments < 1 ||
      installments > AGREEMENT_MAX_INSTALLMENTS
    ) {
      return {
        ok: false,
        message: `El número de cuotas debe ser un entero entre 1 y ${AGREEMENT_MAX_INSTALLMENTS}.`,
      };
    }
    const rate =
      args.interest_rate === undefined || args.interest_rate === null
        ? 0
        : Number(args.interest_rate);
    if (!Number.isFinite(rate) || rate < 0 || rate > AGREEMENT_MAX_INTEREST) {
      return {
        ok: false,
        message:
          'La tasa de interés del acuerdo debe estar entre 0 % y 9,9999 % sobre el saldo.',
      };
    }
    const start = cleanString(args.start_date);
    if (
      !start ||
      !DATE_ONLY.test(start) ||
      Number.isNaN(new Date(start).getTime())
    ) {
      return {
        ok: false,
        message:
          'La fecha de la primera cuota debe tener el formato AAAA-MM-DD.',
      };
    }
    const ar = await readReceivable(id);
    if (!ar) {
      return {
        ok: false,
        message: 'La cuenta por cobrar no existe o no es de esta tienda. Búscala con list_receivables o get_customer_statement.',
      };
    }
    const label = receivableLabel(ar);
    if (!OPEN_STATUSES.includes(ar.status)) {
      return {
        ok: false,
        message: `No se puede crear un acuerdo para ${label}: está ${(AR_STATUS_LABELS[ar.status] ?? ar.status).toLowerCase()}.`,
      };
    }
    const balance = num(ar.balance);
    if (balance <= 0) {
      return { ok: false, message: `${label} no tiene saldo pendiente.` };
    }
    const notes = cleanString(args.notes);
    const dto = {
      num_installments: installments,
      interest_rate: rate,
      start_date: start,
      ...(notes ? { notes } : {}),
    };
    const active_agreements = (
      (ar.payment_agreements ?? []) as Record<string, any>[]
    )
      .filter((agreement) => agreement.state === 'active')
      .map((agreement) => agreement.agreement_number as string);
    return {
      ok: true,
      ar,
      label,
      dto,
      schedule: buildPaymentAgreementSchedule(balance, dto),
      balance,
      active_agreements,
    };
  }

  // ─── Plan del castigo (vista previa y aplicación) ──────────────────
  type WriteOffPlan =
    | { ok: false; message: string }
    | {
        ok: true;
        ar: Record<string, any>;
        label: string;
        balance: number;
        reason: string;
        customer_before: number;
      };

  async function planWriteOff(
    args: Record<string, any>,
  ): Promise<WriteOffPlan> {
    const id = toPositiveInt(args.receivable_id);
    if (id === null) {
      return {
        ok: false,
        message:
          'Falta la cuenta por cobrar: búscala con get_customer_statement o list_receivables.',
      };
    }
    const reason = cleanString(args.reason);
    if (!reason || reason.length < MIN_REASON_LENGTH) {
      return {
        ok: false,
        message:
          'Castigar cartera exige un motivo (por ejemplo, «cliente ilocalizable tras 180 días de cobro»).',
      };
    }
    const ar = await readReceivable(id);
    if (!ar) {
      return {
        ok: false,
        message: 'La cuenta por cobrar no existe o no es de esta tienda. Búscala con list_receivables o get_customer_statement.',
      };
    }
    const label = receivableLabel(ar);
    if (!OPEN_STATUSES.includes(ar.status)) {
      return {
        ok: false,
        message: `No se puede castigar ${label}: está ${(AR_STATUS_LABELS[ar.status] ?? ar.status).toLowerCase()}.`,
      };
    }
    const balance = num(ar.balance);
    const open = await deps.agingService.getAgingDetail({
      customer_id: ar.customer_id,
    });
    const customer_before = round2(
      open.reduce((sum, row) => sum + row.balance, 0),
    );
    return {
      ok: true,
      ar,
      label,
      balance,
      reason: reason.slice(0, 500),
      customer_before,
    };
  }

  // ─── Plan del perfil de cobro (vista previa y aplicación) ──────────
  type CollectionPatch = { email?: string | null; phone?: string | null };
  type ProfilePlan =
    | { ok: false; message: string }
    | {
        ok: true;
        customer_id: number;
        name: string;
        current: { email: string | null; phone: string | null };
        patch: CollectionPatch;
        /**
         * Nombre y apellido actuales: `CustomersService.update` guarda
         * `dto.first_name ?? ''`, así que un PATCH parcial los borraría. Se
         * reenvían igual que en la edición masiva de clientes.
         */
        keep: { first_name: string; last_name: string };
      };

  const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const PHONE = /^[\d+#*\s()-]*$/;

  async function planProfile(
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<ProfilePlan> {
    if (!context?.store_id) {
      return {
        ok: false,
        message:
          'Sin tienda en contexto: el cliente se edita dentro de una tienda.',
      };
    }
    const id = toPositiveInt(args.customer_id);
    if (id === null) {
      return {
        ok: false,
        message:
          'Falta el cliente: búscalo con get_customer_statement o list_receivables.',
      };
    }
    const patch: CollectionPatch = {};
    if (args.email !== undefined) {
      const email = cleanString(args.email);
      if (email && !EMAIL.test(email)) {
        return { ok: false, message: `«${email}» no es un correo válido.` };
      }
      patch.email = email ? email.toLowerCase() : null;
    }
    if (args.phone !== undefined) {
      const phone = cleanString(args.phone);
      if (phone && !PHONE.test(phone)) {
        return {
          ok: false,
          message:
            'El teléfono solo puede contener números y los símbolos + # * ( ) -',
        };
      }
      patch.phone = phone ?? null;
    }
    if (!Object.keys(patch).length) {
      return {
        ok: false,
        message: 'Indica el correo o el teléfono de cobro que quieres cambiar.',
      };
    }
    let customer: Record<string, any>;
    try {
      customer = (await deps.customersService.findOne(
        context.store_id,
        id,
      )) as any;
    } catch {
      return {
        ok: false,
        message:
          'El cliente no existe o no es de esta tienda. Búscalo con list_receivables o get_customer_statement.',
      };
    }
    const name =
      `${customer.first_name ?? ''} ${customer.last_name ?? ''}`.trim() ||
      customer.legal_name ||
      'Cliente sin nombre';
    const current = {
      email: customer.email ?? null,
      phone: customer.phone ?? null,
    };
    const changed: CollectionPatch = {};
    if (patch.email !== undefined && patch.email !== current.email)
      changed.email = patch.email;
    if (patch.phone !== undefined && patch.phone !== current.phone)
      changed.phone = patch.phone;
    if (!Object.keys(changed).length) {
      return {
        ok: false,
        message: `${name} ya tiene esos datos de cobro: no hay nada que cambiar.`,
      };
    }
    return {
      ok: true,
      customer_id: id,
      name,
      current,
      patch: changed,
      keep: {
        first_name: customer.first_name ?? '',
        last_name: customer.last_name ?? '',
      },
    };
  }

  const PROFILE_LABELS: Record<string, string> = {
    email: 'Correo de cobro',
    phone: 'Teléfono de cobro',
  };

  return [
    // ─── get_receivables_aging (N0) ──────────────────────────────────
    {
      name: 'get_receivables_aging',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Muestra la cartera por edades de la tienda, igual que el reporte «Antigüedad de cartera» de la pantalla. Úsala para «cuánto me deben y hace cuánto» o «quiénes son los que más me deben». No la uses para ver las cuentas una por una (list_receivables) ni el detalle de un cliente (get_customer_statement). No tiene requisitos. Devuelve el saldo al día y vencido (1 a 30, 31 a 60, 61 a 90, 91 a 120 y más de 120 días), total, número de cuentas y los clientes que más deben con su saldo por edad; solo cartera abierta (abierta, parcial o vencida), sin cupo de crédito. No pide confirmación. Ejemplo: {"top_customers": 10}',
      parameters: {
        type: 'object',
        properties: {
          top_customers: {
            type: 'number',
            description: `Cuántos clientes listar, de mayor a menor saldo (1-${MAX_TOP_CUSTOMERS}, por defecto ${DEFAULT_TOP_CUSTOMERS}).`,
          },
        },
      },
      requiredPermissions: [PERM_AR_READ],
      handler: guard(async (args, context) => {
        const now = new Date();
        const [screen, detail] = await Promise.all([
          deps.agingService.getAgingReport(),
          deps.agingService.getAgingDetail({ now }),
        ]);
        const limit = Math.min(
          MAX_TOP_CUSTOMERS,
          Math.max(
            1,
            toPositiveInt(args.top_customers) ?? DEFAULT_TOP_CUSTOMERS,
          ),
        );
        const byCustomer = new Map<
          number,
          {
            customer: string;
            buckets: Record<ArAgingBucketKey, number>;
            total: number;
            accounts: number;
          }
        >();
        for (const row of detail) {
          const entry = byCustomer.get(row.customer_id) ?? {
            customer: row.customer_name,
            buckets: emptyBuckets(),
            total: 0,
            accounts: 0,
          };
          entry.buckets[row.bucket] = round2(
            entry.buckets[row.bucket] + row.balance,
          );
          entry.total = round2(entry.total + row.balance);
          entry.accounts += 1;
          byCustomer.set(row.customer_id, entry);
        }
        const customers = [...byCustomer.entries()]
          .sort((a, b) => b[1].total - a[1].total)
          .slice(0, limit)
          .map(([customer_id, entry]) => ({
            customer: entry.customer,
            customer_id,
            total: entry.total,
            accounts: entry.accounts,
            by_age: presentBuckets(entry.buckets),
          }));
        return {
          as_of: await storeDay(deps, context.store_id, now),
          by_age: presentBuckets(screen.buckets),
          total: num(screen.total),
          accounts: screen.record_count,
          customers_with_balance: byCustomer.size,
          top_customers: customers,
          note: `Totales del reporte de la pantalla. ${SCOPE_NOTE}`,
        };
      }),
    },

    // ─── get_customer_statement (N0) ─────────────────────────────────
    {
      name: 'get_customer_statement',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Da el estado de cuenta de un cliente en la cartera de la tienda. Úsala para «cuánto me debe este cliente y de qué facturas» o «muéstrame los abonos de este cliente». No la uses para la cartera de todos los clientes (get_receivables_aging) ni para descargar el archivo (export_receivables_report). Requiere customer_id (de list_receivables o get_receivables_aging) o el nombre de un cliente con cuentas por cobrar. Devuelve cada cuenta (documento, fechas, estado, valor, abonado, saldo, días vencidos y rango de edad) con sus abonos y acuerdos de pago, los totales y la cartera abierta por edades, más el teléfono de cobro; el correo solo con detail: true. No incluye cupo de crédito.',
      parameters: {
        type: 'object',
        properties: {
          customer_id: {
            type: 'number',
            description: 'Cliente (uso interno, no se muestra).',
          },
          customer_name: {
            type: 'string',
            description: 'Nombre del cliente, si no hay customer_id.',
          },
          include_closed: {
            type: 'boolean',
            description:
              'Incluir cuentas pagadas, castigadas o anuladas (por defecto sí).',
          },
          detail: {
            type: 'boolean',
            description:
              'true para incluir el correo de cobro del cliente (por defecto no).',
          },
        },
      },
      requiredPermissions: [PERM_AR_READ],
      handler: guard(async (args, context) => {
        const resolved = await resolveCustomer(args);
        if (!resolved.ok) return resolved.result;
        const { rows, total, capped } = await customerReceivables(
          resolved.customer_id,
        );
        if (capped) {
          return {
            error: `Este cliente tiene ${total} cuentas por cobrar; el estado de cuenta en el chat llega hasta ${STATEMENT_MAX_ROWS}.`,
            next_step: 'Ofrece export_receivables_report con este cliente.',
          };
        }
        if (!rows.length) {
          return {
            error: 'Este cliente no tiene cuentas por cobrar en esta tienda.',
            next_step: 'Díselo a la persona.',
          };
        }
        const now = new Date();
        const include_closed = args.include_closed !== false;
        const by_age = emptyBuckets();
        let original = 0;
        let paid = 0;
        let open_balance = 0;
        let open_accounts = 0;
        const accounts: Record<string, unknown>[] = [];
        for (const ar of rows) {
          const is_open = OPEN_STATUSES.includes(ar.status);
          original += num(ar.original_amount);
          paid += num(ar.paid_amount);
          let days_overdue: number | null = null;
          let range: string | null = null;
          if (is_open) {
            days_overdue = arAgingDaysOverdue(ar.due_date, now);
            const bucket = arAgingBucketKey(days_overdue);
            by_age[bucket] = round2(by_age[bucket] + num(ar.balance));
            open_balance += num(ar.balance);
            open_accounts += 1;
            range = BUCKET_LABELS[bucket];
          }
          if (!is_open && !include_closed) continue;
          accounts.push({
            receivable_id: ar.id,
            document: cleanString(ar.document_number) ?? 'Sin número',
            issued: isoDay(ar.issue_date),
            due: isoDay(ar.due_date),
            status: AR_STATUS_LABELS[ar.status] ?? ar.status,
            original_amount: num(ar.original_amount),
            paid_amount: num(ar.paid_amount),
            balance: is_open ? num(ar.balance) : 0,
            ...(days_overdue !== null
              ? { days_overdue: Math.max(0, days_overdue), age_range: range }
              : {}),
            payments: ((ar.ar_payments ?? []) as Record<string, any>[]).map(
              (p) => ({
                date: isoDay(p.payment_date),
                amount: num(p.amount),
                ...(num(p.given_back_amount) > 0
                  ? { returned_amount: num(p.given_back_amount) }
                  : {}),
                ...(cleanString(p.payment_method)
                  ? { method: p.payment_method }
                  : {}),
                ...(cleanString(p.reference) ? { reference: p.reference } : {}),
              }),
            ),
            agreements: (
              (ar.payment_agreements ?? []) as Record<string, any>[]
            ).map((a) => ({
              number: a.agreement_number,
              state: AGREEMENT_STATE_LABELS[a.state] ?? a.state,
              installments: a.num_installments,
              total: num(a.total_amount),
            })),
          });
        }
        const first = rows[0];
        return {
          customer: first.customer?.name || 'Cliente sin nombre',
          collection_profile: {
            ...(args.detail === true
              ? { email: first.customer?.email ?? null }
              : {}),
            phone: first.customer?.phone ?? null,
          },
          as_of: await storeDay(deps, context.store_id, now),
          totals: {
            accounts: rows.length,
            open_accounts,
            original_amount: round2(original),
            paid_amount: round2(paid),
            open_balance: round2(open_balance),
          },
          open_by_age: presentBuckets(by_age),
          accounts,
          note: SCOPE_NOTE,
        };
      }),
    },

    // ─── export_receivables_report (N0, exportación) ─────────────────
    {
      name: 'export_receivables_report',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Exporta a Excel la cartera por edades, con los totales del reporte «Antigüedad de cartera». Úsala para «descárgame la cartera en Excel» o «expórtame lo que me debe Ana», solo cuando la persona pide descargar o exportar. No la uses para consultar saldos en el chat (get_receivables_aging) ni el estado de cuenta (get_customer_statement). Requiere que haya cartera abierta. Puedes limitarla a un cliente (customer_id o nombre). Devuelve el archivo con las hojas «Edades», «Detalle» (una fila por cuenta abierta) y «Filtros», las cifras y el enlace, que vence en 15 minutos.',
      parameters: {
        type: 'object',
        properties: {
          customer_id: {
            type: 'number',
            description: 'Solo este cliente (uso interno, no se muestra).',
          },
          customer_name: {
            type: 'string',
            description: 'Solo este cliente, por nombre.',
          },
        },
      },
      requiredPermissions: [PERM_AR_READ],
      handler: guard(async (args, context) => {
        let customer_id: number | undefined;
        if (args.customer_id != null || cleanString(args.customer_name)) {
          const resolved = await resolveCustomer(args);
          if (!resolved.ok) return resolved.result;
          customer_id = resolved.customer_id;
        }
        const now = new Date();
        const [screen, detail] = await Promise.all([
          customer_id
            ? Promise.resolve(null)
            : deps.agingService.getAgingReport(),
          deps.agingService.getAgingDetail({ customer_id, now }),
        ]);
        if (!detail.length) {
          return {
            error: customer_id
              ? 'Este cliente no tiene cartera abierta en esta tienda.'
              : 'La tienda no tiene cartera abierta.',
            next_step: 'Díselo a la persona.',
          };
        }
        const by_age = emptyBuckets();
        for (const row of detail)
          by_age[row.bucket] = round2(by_age[row.bucket] + row.balance);
        const detail_total = round2(
          detail.reduce((sum, row) => sum + row.balance, 0),
        );
        if (screen) {
          // Totales = pantalla: si el detalle no cuadra con el reporte (la
          // cartera cambió entre las dos lecturas), no se entrega otro total.
          const mismatch =
            round2(Number(screen.total)) !== detail_total ||
            AR_AGING_BUCKETS.some(
              (b) =>
                round2(Number(screen.buckets?.[b.key] ?? 0)) !== by_age[b.key],
            );
          if (mismatch) {
            return {
              error:
                'La cartera cambió mientras se armaba el archivo y el detalle no cuadra con el reporte de la pantalla.',
              next_step: 'Vuelve a intentar la exportación en un momento.',
            };
          }
        }
        const customer_label = customer_id ? detail[0].customer_name : 'Todos';
        const tz = await deps
          .storeTimezone(context.store_id)
          .catch(() => DEFAULT_STORE_TIMEZONE);
        const detailColumns: ReportColumn[] = [
          { key: 'customer', header: 'Cliente', type: 'text', width: 32 },
          { key: 'document', header: 'Documento', type: 'text', width: 18 },
          { key: 'issued', header: 'Emisión', type: 'text', width: 12 },
          { key: 'due', header: 'Vencimiento', type: 'text', width: 12 },
          { key: 'status', header: 'Estado', type: 'text', width: 12 },
          {
            key: 'days_overdue',
            header: 'Días vencidos',
            type: 'number',
            width: 12,
          },
          { key: 'range', header: 'Rango', type: 'text', width: 16 },
          {
            key: 'original_amount',
            header: 'Valor',
            type: 'currency',
            width: 16,
          },
          {
            key: 'paid_amount',
            header: 'Abonado',
            type: 'currency',
            width: 16,
          },
          { key: 'balance', header: 'Saldo', type: 'currency', width: 16 },
        ];
        const detailRows = [...detail]
          .sort(
            (a, b) =>
              a.customer_name.localeCompare(b.customer_name, 'es') ||
              a.days_overdue - b.days_overdue,
          )
          .map((row: ArAgingDetailRow) => ({
            customer: row.customer_name,
            document: row.document_number ?? 'Sin número',
            issued: isoDay(row.issue_date) ?? '',
            due: isoDay(row.due_date) ?? '',
            status: AR_STATUS_LABELS[row.status] ?? row.status,
            days_overdue: Math.max(0, row.days_overdue),
            range: BUCKET_LABELS[row.bucket],
            original_amount: row.original_amount,
            paid_amount: row.paid_amount,
            balance: row.balance,
          }));
        const buffer = await buildReportBuffer({
          sheets: [
            {
              name: 'Filtros',
              tz,
              columns: [
                { key: 'filter', header: 'Filtro', type: 'text', width: 30 },
                { key: 'value', header: 'Valor', type: 'text', width: 70 },
              ],
              rows: [
                { filter: 'Reporte', value: 'Cartera por edades' },
                { filter: 'Cliente', value: customer_label },
                { filter: 'Fecha de corte', value: storeDayIn(now, tz) },
                {
                  filter: 'Estados incluidos',
                  value: 'Abierta, Parcial y Vencida',
                },
                {
                  filter: 'Rangos',
                  value: AR_AGING_BUCKETS.map((b) => b.label).join(', '),
                },
                { filter: 'Cuentas', value: String(detail.length) },
                { filter: 'Generado', value: `${localNow(tz)} (${tz})` },
                { filter: 'Origen', value: 'Exportado desde Vex' },
              ],
            },
            {
              name: 'Edades',
              tz,
              columns: [
                { key: 'range', header: 'Rango', type: 'text', width: 20 },
                { key: 'amount', header: 'Saldo', type: 'currency', width: 18 },
              ],
              rows: presentBuckets(by_age),
              totals: { range: 'Total', amount: detail_total },
            },
            {
              name: 'Detalle',
              tz,
              columns: detailColumns,
              rows: detailRows,
              totals: { customer: 'Totales', balance: detail_total },
            },
          ],
        });
        const file = await uploadWorkbook(
          buffer,
          'cartera_por_edades',
          tz,
          context,
        );
        return {
          report: 'Cartera por edades',
          customer: customer_label,
          ...file,
          accounts: detail.length,
          by_age: presentBuckets(by_age),
          total: detail_total,
          expires_in_minutes: LINK_TTL_SECONDS / 60,
          note: DELIVERY_NOTE,
        };
      }),
    },

    // ─── update_customer_collection_profile (N1, standard) ───────────
    {
      name: 'update_customer_collection_profile',
      version: '1',
      domain: DOMAIN,
      description:
        'Cambia los datos de cobro de un cliente: el correo (al que llegan los recordatorios de cuota) y el teléfono, igual que la pantalla de clientes. Úsala para «cambia el correo de cobro de Ana» o «actualiza su teléfono». No la uses para acordar cuotas (create_payment_agreement) ni para castigar la deuda (write_off_receivable). Requiere que el cliente exista en la tienda y permiso para ver y editar clientes. Pasa customer_id (de get_customer_statement o list_receivables) y solo los campos que cambian; vacío borra el dato. No toca el cupo de crédito ni la identidad fiscal. Devuelve el cliente y los datos cambiados.',
      parameters: {
        type: 'object',
        properties: {
          customer_id: {
            type: 'number',
            description: 'Cliente (uso interno, no se muestra).',
          },
          email: {
            type: 'string',
            description: 'Nuevo correo de cobro (vacío para borrarlo).',
          },
          phone: {
            type: 'string',
            description: 'Nuevo teléfono de cobro (vacío para borrarlo).',
          },
        },
        required: ['customer_id'],
      },
      // Como la pantalla: leer al cliente (GET) y editarlo (PATCH).
      requiredPermissions: [PERM_CUSTOMERS_READ, PERM_CUSTOMERS_UPDATE],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      preview: async (args, context): Promise<ToolPreview> => {
        const plan = await planProfile(args ?? {}, context);
        if (!plan.ok)
          return previewError('Datos de cobro del cliente', plan.message);
        return {
          status: 'ok',
          target: `Datos de cobro de ${plan.name}`,
          label: `Cambiar los datos de cobro de ${plan.name}`,
          changes: Object.entries(plan.patch).map(([field, to]) => ({
            field,
            label: PROFILE_LABELS[field],
            from: (plan.current as Record<string, unknown>)[field] ?? '(vacío)',
            to: to ?? '(vacío)',
          })),
          message:
            plan.patch.email === null
              ? 'Los próximos recordatorios de cobro usarán estos datos. Sin correo, el cliente no recibe recordatorios por correo ni puede entrar con él a la tienda en línea.'
              : 'Los próximos recordatorios de cobro usarán estos datos.',
          domain: DOMAIN,
        };
      },
      handler: guard(async (args, context) => {
        const plan = await planProfile(args ?? {}, context);
        if (!plan.ok) return { error: plan.message };
        await deps.customersService.update(
          context.store_id!,
          plan.customer_id,
          { ...plan.keep, ...plan.patch } as any,
        );
        return {
          applied: true,
          customer: plan.name,
          collection_profile: Object.fromEntries(
            Object.entries(plan.patch).map(([field, value]) => [
              PROFILE_LABELS[field],
              value ?? '(vacío)',
            ]),
          ),
          ...(await readBack(
            () =>
              deps.customersService.findOne(
                context.store_id!,
                plan.customer_id,
              ) as Promise<any>,
            (saved) =>
              Object.fromEntries(
                Object.keys(plan.patch).map((field) => [
                  PROFILE_LABELS[field],
                  saved[field] || '(vacío)',
                ]),
              ),
            'get_customer_statement',
          )),
        };
      }),
    },

    // ─── create_payment_agreement (standard, de a una) ───────────────
    {
      name: 'create_payment_agreement',
      version: '1',
      domain: DOMAIN,
      description:
        'Crea un acuerdo de pago en cuotas mensuales sobre el saldo de una cuenta por cobrar, igual que la pantalla de cartera. Úsala para «ponle a Ana tres cuotas» o «acordemos pagos mensuales de esa factura». No la uses para registrar un abono (collect_receivable) ni para dar la deuda por perdida (write_off_receivable). Requiere una cuenta abierta, parcial o vencida con saldo; pasa su receivable_id de get_customer_statement o list_receivables. Admite interés sobre el saldo (0 a 9,9999 %) y notas, y la vista previa muestra cada cuota antes de confirmar. Un acuerdo por confirmación, nunca en lote. Devuelve el número del acuerdo y sus cuotas.',
      parameters: {
        type: 'object',
        properties: {
          receivable_id: {
            type: 'number',
            description: 'Cuenta por cobrar (uso interno, no se muestra).',
          },
          num_installments: {
            type: 'number',
            description: `Número de cuotas mensuales (1-${AGREEMENT_MAX_INSTALLMENTS}).`,
          },
          start_date: {
            type: 'string',
            description: 'Fecha de la primera cuota, AAAA-MM-DD.',
          },
          interest_rate: {
            type: 'number',
            description:
              'Interés total sobre el saldo, en porcentaje (0 por defecto).',
          },
          notes: {
            type: 'string',
            description: 'Notas del acuerdo (opcional).',
          },
        },
        required: ['receivable_id', 'num_installments', 'start_date'],
      },
      requiredPermissions: [PERM_AR_AGREEMENT],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      // Sin forma de anular un acuerdo desde la pantalla: de a uno, con su
      // propia tarjeta, nunca en un lote.
      irreversible: true,
      preview: async (args): Promise<ToolPreview> => {
        const plan = await planAgreement(args ?? {});
        if (!plan.ok) return previewError('Acuerdo de pago', plan.message);
        const { schedule } = plan;
        const changes: ToolPreview['changes'] = [
          {
            field: 'saldo',
            label: 'Saldo de la cuenta',
            from: money(plan.balance),
            to: money(plan.balance),
          },
          {
            field: 'interes',
            label: 'Interés',
            from: null,
            to: `${plan.dto.interest_rate} %`,
          },
          {
            field: 'total_acuerdo',
            label: 'Total del acuerdo',
            from: null,
            to: money(schedule.total_with_interest),
          },
          {
            field: 'cuotas',
            label: 'Cuotas',
            from: null,
            to: String(plan.dto.num_installments),
          },
          ...schedule.installments.map((inst) => ({
            field: `cuota_${inst.installment_number}`,
            label: `Cuota ${inst.installment_number} · vence ${isoDay(inst.due_date)}`,
            from: null,
            to: money(inst.amount),
          })),
        ];
        if (plan.dto.notes) {
          changes.push({
            field: 'notas',
            label: 'Notas',
            from: null,
            to: plan.dto.notes,
          });
        }
        const warning = plan.active_agreements.length
          ? ` Ojo: ya tiene ${plan.active_agreements.length === 1 ? 'el acuerdo activo' : 'los acuerdos activos'} ${plan.active_agreements.join(', ')}.`
          : '';
        return {
          status: plan.active_agreements.length ? 'warning' : 'ok',
          target: `Acuerdo de pago de ${plan.label}`,
          label: `Crear un acuerdo de ${plan.dto.num_installments} cuota${plan.dto.num_installments === 1 ? '' : 's'} para ${plan.label}`,
          changes,
          message: `El acuerdo queda activo y no se puede anular desde Vex.${warning}`,
          domain: DOMAIN,
        };
      },
      handler: guard(async (args, context) => {
        if (!context.user_id) {
          return {
            error:
              'Sin usuario en contexto: el acuerdo necesita quién lo crea.',
          };
        }
        const plan = await planAgreement(args ?? {});
        if (!plan.ok) return { error: plan.message };
        const agreement: any = await deps.agreementService.create(
          plan.ar.id,
          plan.dto as any,
          context.user_id,
        );
        return {
          applied: true,
          agreement: agreement?.agreement_number,
          receivable: plan.label,
          total: num(
            agreement?.total_amount ?? plan.schedule.total_with_interest,
          ),
          installments: (
            (agreement?.agreement_installments ??
              plan.schedule.installments) as any[]
          ).map((inst) => ({
            number: inst.installment_number,
            due: isoDay(inst.due_date),
            amount: num(inst.amount),
            ...(inst.state
              ? { state: INSTALLMENT_STATE_LABELS[inst.state] ?? inst.state }
              : {}),
          })),
          ...(await readBack(
            async () =>
              (
                (await deps.agreementService.findByAr(plan.ar.id)) as any[]
              ).find((saved) => saved.id === agreement?.id),
            (saved: any) => ({
              acuerdo: saved.agreement_number,
              estado: AGREEMENT_STATE_LABELS[saved.state] ?? saved.state,
              total: num(saved.total_amount),
              cuotas: (saved.agreement_installments ?? []).map((inst: any) => ({
                numero: inst.installment_number,
                vence: isoDay(inst.due_date),
                valor: num(inst.amount),
                estado: INSTALLMENT_STATE_LABELS[inst.state] ?? inst.state,
              })),
            }),
            'get_customer_statement',
          )),
        };
      }),
    },

    // ─── write_off_receivable (N2, standard, irreversible) ───────────
    {
      name: 'write_off_receivable',
      version: '1',
      domain: DOMAIN,
      description:
        'Castiga una cuenta por cobrar incobrable, igual que «Castigar» en la pantalla de cartera: sale de la cartera y se registra el asiento de castigo. Úsala para «ese cliente desapareció, castiga la deuda» o «da por perdida esa factura». No la uses para registrar un pago (collect_receivable) ni para dar plazos (create_payment_agreement). Requiere una cuenta abierta, parcial o vencida y el motivo. La vista previa muestra el saldo antes y después; pasa receivable_id de get_customer_statement o list_receivables. Es irreversible: de a una, nunca en un lote. Devuelve el valor castigado y el saldo resultante.',
      parameters: {
        type: 'object',
        properties: {
          receivable_id: {
            type: 'number',
            description: 'Cuenta por cobrar (uso interno, no se muestra).',
          },
          reason: {
            type: 'string',
            description: 'Motivo del castigo (obligatorio).',
          },
        },
        required: ['receivable_id', 'reason'],
      },
      requiredPermissions: [PERM_AR_WRITE_OFF],
      requiresConfirmation: true,
      fiscalResponsibility: 'standard',
      irreversible: true,
      preview: async (args): Promise<ToolPreview> => {
        const plan = await planWriteOff(args ?? {});
        if (!plan.ok) return previewError('Castigar cartera', plan.message);
        const customer = plan.ar.customer?.name || 'el cliente';
        return {
          status: 'warning',
          target: `Castigar ${plan.label}`,
          label: `Castigar ${plan.label}`,
          changes: [
            {
              field: 'estado',
              label: 'Estado',
              from: AR_STATUS_LABELS[plan.ar.status] ?? plan.ar.status,
              to: 'Castigada',
            },
            {
              field: 'saldo_por_cobrar',
              label: 'Saldo por cobrar de la cuenta',
              from: money(plan.balance),
              to: money(0),
            },
            {
              field: 'cartera_del_cliente',
              label: `Cartera abierta de ${customer}`,
              from: money(plan.customer_before),
              to: money(Math.max(0, plan.customer_before - plan.balance)),
            },
            {
              field: 'valor_castigado',
              label: 'Valor castigado',
              from: null,
              to: money(plan.balance),
            },
            { field: 'motivo', label: 'Motivo', from: null, to: plan.reason },
          ],
          message:
            'Castigar es irreversible: la cuenta sale de la cartera por cobrar, se registra el asiento de castigo y no se puede deshacer.',
          domain: DOMAIN,
        };
      },
      handler: guard(async (args, context) => {
        if (!context.user_id) {
          return {
            error:
              'Sin usuario en contexto: el castigo necesita quién lo aprueba.',
          };
        }
        const plan = await planWriteOff(args ?? {});
        if (!plan.ok) return { error: plan.message };
        const row: any = await deps.accountsReceivableService.writeOff(
          plan.ar.id,
          context.user_id,
          plan.reason,
        );
        const check = await readBack(
          () =>
            deps.accountsReceivableService.findOne(plan.ar.id) as Promise<any>,
          // El castigo cambia el estado; el saldo de la fila no se toca.
          (saved) => ({
            estado: AR_STATUS_LABELS[saved.status] ?? saved.status,
            saldo_castigado: num(saved.balance),
          }),
          'get_receivable',
        );
        // Un abono entre el plan y el castigo baja el saldo: manda el guardado.
        const writtenOff = check.verificado
          ? check.quedo.saldo_castigado
          : num(row?.balance ?? plan.balance);
        return {
          applied: true,
          receivable: plan.label,
          status: 'Castigada',
          written_off_amount: writtenOff,
          balance_before: writtenOff,
          balance_after: 0,
          reason: plan.reason,
          ...check,
        };
      }),
    },
  ];
}
