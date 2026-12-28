import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  dateOnlyString,
  localDateString,
  resolveStoreTimezoneOrDefault,
} from '../../../../common/utils/store-timezone.util';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import {
  findClosedPeriodCovering,
  yearsOfRange,
} from '../../accounting/fiscal-periods/fiscal-period-lifecycle.service';

/** QUI-1454 — en qué mes queda el gasto de una liquidación. */
export const SETTLEMENT_EXPENSE_MONTHS = [
  'termination',
  'approval',
  'custom',
] as const;
export type SettlementExpenseMonth = (typeof SETTLEMENT_EXPENSE_MONTHS)[number];

type UnscopedClient = ReturnType<StorePrismaService['withoutScope']>;

interface SettlementBooks {
  organization_id: number;
  /** `null`: la tienda todavía no lleva libros, así que no tiene meses cerrados. */
  accounting_entity_id: number | null;
}

/** Hoy en la tienda de la liquidación (Colombia si es de toda la organización). */
export async function settlementToday(
  client: UnscopedClient,
  store_id: number | null,
  now: Date,
): Promise<string> {
  return localDateString(
    now,
    await resolveStoreTimezoneOrDefault(client, store_id),
  );
}

/** Las fechas entre las que se puede elegir y los meses de ese rango ya cerrados. */
export async function settlementExpenseDateOptions(
  client: UnscopedClient,
  books: SettlementBooks,
  termination_date: Date,
  today: string,
) {
  const termination = dateOnlyString(termination_date);
  // Un retiro que todavía no llega no deja un gasto con fecha futura.
  const from = termination <= today ? termination : today;
  const start = new Date(from);
  const end = new Date(today);
  const { organization_id, accounting_entity_id } = books;

  const [periods, sessions] =
    accounting_entity_id === null
      ? [[], []]
      : await Promise.all([
          client.fiscal_periods.findMany({
            where: {
              organization_id,
              OR: [{ accounting_entity_id }, { accounting_entity_id: null }],
              status: 'closed',
              start_date: { lte: end },
              end_date: { gte: start },
            },
            orderBy: { start_date: 'asc' },
            select: { id: true, name: true, start_date: true, end_date: true },
          }),
          client.fiscal_close_sessions.findMany({
            where: {
              accounting_entity_id,
              close_type: 'annual',
              status: 'closed',
              period_year: { in: yearsOfRange(start, end) },
            },
            select: { period_year: true },
          }),
        ]);

  return {
    termination_date: termination,
    termination_available: termination <= today,
    today,
    closed_months: periods.map((period) => ({
      id: period.id,
      name: period.name,
      start_date: dateOnlyString(period.start_date),
      end_date: dateOnlyString(period.end_date),
    })),
    locked_years: [...new Set(sessions.map((session) => session.period_year))],
  };
}

/**
 * Convierte lo elegido en la fecha del gasto y la valida: entre el retiro y hoy, y en
 * un mes abierto. `shown` es la fecha que vio la persona; si ya no es la misma (cambió
 * el día mientras decidía), no se aprueba con otra.
 */
export async function resolveSettlementExpenseDate(
  client: UnscopedClient,
  books: SettlementBooks,
  termination_date: Date,
  choice: { month: SettlementExpenseMonth; shown?: string },
  today: string,
): Promise<Date> {
  const termination = dateOnlyString(termination_date);
  const day =
    choice.month === 'termination'
      ? termination
      : choice.month === 'approval'
        ? today
        : choice.shown;

  if (!day || (choice.shown && choice.shown !== day)) {
    throw new VendixHttpException(ErrorCodes.SETTLEMENT_VALIDATE_005);
  }
  if (choice.month !== 'approval' && (day < termination || day > today)) {
    throw new VendixHttpException(ErrorCodes.SETTLEMENT_VALIDATE_004);
  }

  // Medianoche UTC del día, igual que las demás fechas de los asientos.
  const date = new Date(day);
  const closed =
    books.accounting_entity_id === null
      ? null
      : await findClosedPeriodCovering(client, {
          organization_id: books.organization_id,
          accounting_entity_id: books.accounting_entity_id,
          date,
        });
  if (closed) throw new VendixHttpException(ErrorCodes.SETTLEMENT_VALIDATE_006);
  return date;
}
