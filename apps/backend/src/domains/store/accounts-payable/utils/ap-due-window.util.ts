import { RequestContextService } from '../../../../common/context/request-context.service';
import {
  dateOnlyString,
  daysBetweenDateStrings,
  localDateString,
  resolveStoreTimezoneOrDefault,
} from '../../../../common/utils/store-timezone.util';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Cuentas que todavía se deben. Castigar una cuenta no cancela sus cuotas, así
 * que una suma o lista de cuotas también debe mirar el estado de su cuenta.
 */
export const AP_OWED_STATUSES = ['open', 'partial', 'overdue'];

/**
 * Días de mora hasta `today` (medianoche UTC del día de la tienda). Se calculan
 * y no se leen de `days_overdue`: ese dato se guarda al vencer la cuenta y no
 * vuelve a subir.
 */
export function apDaysOverdue(dueDate: Date, today: Date): number {
  return Math.max(
    daysBetweenDateStrings(dateOnlyString(dueDate), dateOnlyString(today)),
    0,
  );
}

/**
 * De hoy a `days` días, incluidos ambos. Las fechas de vencimiento no tienen
 * hora (medianoche UTC): «hoy» es el día de la tienda y lo que vence hoy cuenta
 * hasta que el día termina.
 */
export async function apDueWindow(
  prisma: StorePrismaService,
  days: number,
): Promise<{ gte: Date; lte: Date }> {
  const timezone = await resolveStoreTimezoneOrDefault(
    prisma,
    RequestContextService.getStoreId(),
  );
  const gte = new Date(`${localDateString(new Date(), timezone)}T00:00:00.000Z`);
  return { gte, lte: new Date(gte.getTime() + days * DAY_MS) };
}
