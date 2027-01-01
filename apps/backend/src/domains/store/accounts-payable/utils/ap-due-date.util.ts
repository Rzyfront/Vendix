import type { Prisma } from '@prisma/client';
import {
  DEFAULT_STORE_TIMEZONE,
  dateOnlyString,
  daysBetweenDateStrings,
  localDateString,
} from '../../../../common/utils/store-timezone.util';
import { AP_OWED_STATUSES } from './ap-due-window.util';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Plazo de una deuda sin fecha escogida. */
export const DEFAULT_DUE_DAYS = 30;
export const MAX_DUE_DAYS = 365;

/** El único lugar que convierte un plazo en días en una fecha de vencimiento. */
export function dueAfterDays(from: Date, days = DEFAULT_DUE_DAYS): Date {
  return new Date(from.getTime() + days * DAY_MS);
}

/** QUI-1453 — cuándo vence una compra a cuotas. */
export const PURCHASE_DUE_RULES = ['next_installment', 'last_installment', 'days'] as const;
export type PurchaseDueRule = (typeof PURCHASE_DUE_RULES)[number];

export interface PurchaseDueRuleValue {
  rule: PurchaseDueRule;
  /** Solo cuenta con la regla `days`. */
  days: number;
}

/** Lo que una compra guarda sobre su vencimiento. */
export interface PurchaseDueTerms {
  /** Fecha escogida a mano: siempre manda. */
  payment_due_date: Date | null;
  /** NULL = la de siempre, 30 días. */
  payment_due_rule?: string | null;
  payment_due_days?: number | null;
}

/** Sección de `store_settings` con la regla de la tienda. Tiene su propia entrada. */
export const PURCHASES_SETTINGS_KEY = 'purchases';

/** Regla guardada en la configuración, o `null` si la tienda nunca la cambió. */
export function storedPurchaseDueRule(settings: unknown): PurchaseDueRuleValue | null {
  const saved = (settings as Record<string, any> | null | undefined)?.[PURCHASES_SETTINGS_KEY];
  if (!PURCHASE_DUE_RULES.includes(saved?.due_rule)) return null;
  const days = Number(saved.due_days);
  return {
    rule: saved.due_rule,
    days: Number.isInteger(days) && days >= 1 && days <= MAX_DUE_DAYS ? days : DEFAULT_DUE_DAYS,
  };
}

/**
 * Para las entradas que reemplazan toda la configuración: `next` queda con la
 * regla guardada, nunca con la que haya recibido.
 */
export function keepStoredPurchasesSettings(
  next: Record<string, unknown>,
  stored: unknown,
): void {
  const saved = (stored as Record<string, unknown> | null | undefined)?.[PURCHASES_SETTINGS_KEY];
  if (saved) next[PURCHASES_SETTINGS_KEY] = saved;
  else delete next[PURCHASES_SETTINGS_KEY];
}

/** Las columnas de `purchase_orders` para una regla. */
export function purchaseDueColumns(value: PurchaseDueRuleValue) {
  return {
    payment_due_rule: value.rule,
    payment_due_days: value.rule === 'days' ? value.days : null,
  };
}

/**
 * Regla con la que nace una compra: la de la tienda dueña de la bodega. Vacío
 * (30 días) si la tienda nunca la cambió o si la bodega es de la organización.
 */
export async function newPurchaseDueColumns(
  tx: Pick<Prisma.TransactionClient, 'store_settings'>,
  location_id: number,
): Promise<Partial<ReturnType<typeof purchaseDueColumns>>> {
  const row = await tx.store_settings.findFirst({
    where: { stores: { inventory_locations: { some: { id: location_id } } } },
    select: { settings: true },
  });
  const value = storedPurchaseDueRule(row?.settings);
  return value ? purchaseDueColumns(value) : {};
}

/**
 * Enlaza con su compra las cuotas copiadas antes de QUI-714, que no guardaban el
 * enlace: por fecha y monto, con la misma regla de `syncApSchedulesFromPoInTx`.
 */
export async function linkPoSchedulesToAp(
  tx: any,
  purchase_order_id: number,
  accounts_payable_id: number,
): Promise<void> {
  const unlinked = await tx.purchase_order_payment_schedules.findMany({
    where: {
      purchase_order_id,
      status: 'materialized',
      ap_payment_schedule_id: null,
    },
    orderBy: { id: 'asc' },
  });
  for (const s of unlinked) {
    const match = await tx.ap_payment_schedules.findFirst({
      where: {
        accounts_payable_id,
        scheduled_date: s.scheduled_date,
        amount: s.amount,
        purchase_order_schedule: { is: null },
      },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    if (!match) continue;
    await tx.purchase_order_payment_schedules.update({
      where: { id: s.id },
      data: { ap_payment_schedule_id: match.id },
    });
  }
}

const cents = (value: unknown) => Math.round(Number(value ?? 0) * 100);

interface Installment {
  scheduled_date: Date;
  amount: Prisma.Decimal | number;
  paid_amount: Prisma.Decimal | number;
}

const unpaidCents = (s: Installment) => cents(s.amount) - cents(s.paid_amount);

/**
 * La cuota que da el vencimiento con «próxima» o «última», entre las que faltan
 * por pagar y en orden de fecha. `balance` es lo que se debe de verdad: si solo
 * llegó parte de la mercancía, las últimas cuotas todavía no se deben, igual que
 * en `pendingInstallments`.
 */
function dueInstallment(
  rule: string | null | undefined,
  pending: Installment[],
  balance?: unknown,
): Installment | undefined {
  const unpaid = pending.filter((s) => unpaidCents(s) > 0);
  if (rule === 'next_installment') return unpaid[0];
  if (rule !== 'last_installment') return undefined;
  if (balance === undefined) return unpaid.at(-1);
  let left = cents(balance);
  return unpaid
    .filter((s) => {
      const owed = left > 0;
      left -= unpaidCents(s);
      return owed;
    })
    .at(-1);
}

/**
 * Vencimiento de una compra a cuotas que aún no tiene cuenta por pagar: la cuota
 * que dice su regla. `null` con «días» o sin regla: el plazo empieza al recibir.
 */
export function plannedDueDate(
  rule: string | null | undefined,
  pending: Installment[],
): Date | null {
  return dueInstallment(rule, pending)?.scheduled_date ?? null;
}

export interface PayableDueState {
  due_date: Date;
  status: string;
  days_overdue: number;
}

/**
 * QUI-1453 — deja la cuenta de una compra a cuotas con la fecha que dice su
 * regla. Solo toca la fecha y si está vencida; nunca un saldo. Repetirla no
 * cambia nada. Corre con la compra y la cuenta bloqueadas, después de aplicar
 * pagos o cambiar cuotas.
 *
 * Solo cuentas que nacieron de una compra: `source_id` de otra (una cuenta de
 * apertura guarda ahí su importación) puede ser el número de una compra ajena.
 *
 * No hace nada (y devuelve `null`) si la compra no guarda regla, tiene una fecha
 * escogida, no tiene cuotas, o la cuenta está pagada o castigada.
 *
 * Con «próxima» o «última» cuentan las cuotas de la compra que faltan por pagar.
 * Un pago que alguien programó a mano en Cartera no es una cuota pactada.
 */
export async function refreshInstallmentDueDate(
  tx: any,
  accounts_payable_id: number,
  terms: PurchaseDueTerms | undefined,
  now = new Date(),
): Promise<PayableDueState | null> {
  if (!terms?.payment_due_rule || terms.payment_due_date) return null;

  const ap = await tx.accounts_payable.findUnique({
    where: { id: accounts_payable_id },
    select: {
      source_type: true,
      source_id: true,
      issue_date: true,
      due_date: true,
      status: true,
      days_overdue: true,
      paid_amount: true,
      balance: true,
    },
  });
  if (ap?.source_type !== 'purchase_order' || !ap.source_id || !AP_OWED_STATUSES.includes(ap.status)) return null;

  await linkPoSchedulesToAp(tx, ap.source_id, accounts_payable_id);
  const installments: Array<Installment & { status: string }> = await tx.ap_payment_schedules.findMany({
    where: {
      accounts_payable_id,
      purchase_order_schedule: { purchase_order_id: ap.source_id },
    },
    orderBy: [{ scheduled_date: 'asc' }, { id: 'asc' }],
    select: { scheduled_date: true, amount: true, paid_amount: true, status: true },
  });
  if (installments.length === 0) return null;

  let due_date: Date;
  if (terms.payment_due_rule === 'days') {
    due_date = dueAfterDays(ap.issue_date, terms.payment_due_days ?? DEFAULT_DUE_DAYS);
  } else {
    const chosen = dueInstallment(
      terms.payment_due_rule,
      installments.filter((s) => s.status === 'scheduled'),
      ap.balance,
    );
    // Se canceló todo el calendario: la cuenta conserva la fecha que tenía.
    if (!chosen) return null;
    due_date = chosen.scheduled_date;
  }

  const due = dateOnlyString(due_date);
  const next = { due_date, ...dueState(ap, due, now) };
  if (
    due === dateOnlyString(ap.due_date) &&
    next.status === ap.status &&
    next.days_overdue === Number(ap.days_overdue ?? 0)
  ) {
    return null;
  }
  await tx.accounts_payable.update({ where: { id: accounts_payable_id }, data: next });
  return next;
}

/** Al día o vencida, con el mismo «hoy» de la tarea nocturna de mora. */
function dueState(
  ap: { status: string; paid_amount: unknown },
  due: string,
  now: Date,
): Omit<PayableDueState, 'due_date'> {
  const days_overdue = Math.max(
    daysBetweenDateStrings(due, localDateString(now, DEFAULT_STORE_TIMEZONE)),
    0,
  );
  if (days_overdue > 0) return { status: 'overdue', days_overdue };
  if (ap.status !== 'overdue') return { status: ap.status, days_overdue };
  return { status: Number(ap.paid_amount) > 0 ? 'partial' : 'open', days_overdue };
}
