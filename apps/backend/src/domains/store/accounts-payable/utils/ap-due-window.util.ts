import { RequestContextService } from '../../../../common/context/request-context.service';
import {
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
