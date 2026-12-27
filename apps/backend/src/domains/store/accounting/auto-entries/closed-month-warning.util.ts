import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { WAITS_FOR_ENTRY } from './accounting-entry-failure.service';

/** Lo que escribe `AutoEntryService` al rechazar un mes o un año cerrado. */
const CLOSED_MONTH = /FISCAL_PERIOD_(CLOSED|YEAR_LOCKED)|Fiscal period .* is closed/;

/** El pendiente no se puede descartar: registrarlo a mano y reintentarlo lo duplica. */
export const MANUAL_ENTRY_NO_RETRY =
  'Si lo registra a mano, no reintentes después el pendiente: quedaría dos veces.';

/**
 * QUI-1419 — mes («noviembre de 2026») por el que el asiento de un documento quedó
 * en la bandeja: ya está cerrado en Contabilidad. `null` si no espera por eso. Solo
 * sirve para avisar: si no se puede leer, el documento ya quedó aprobado y no falla.
 *
 * `waits_for`: el asiento que este puede estar esperando (el pago, a su aprobación); el
 * mes que se avisa es entonces el de aquel.
 */
export async function closedMonthOfPendingEntry(
  prisma: Pick<StorePrismaService, 'withoutScope'>,
  source: { organization_id: number; source_type: string; source_id: number },
  waits_for?: string,
): Promise<string | null> {
  try {
    const pending = await prisma.withoutScope().accounting_entry_failures.findFirst({
      where: { ...source, resolved_at: null },
      orderBy: { id: 'desc' },
      select: { event_payload: true, error_message: true },
    });
    if (waits_for && pending?.error_message.startsWith(WAITS_FOR_ENTRY)) {
      return closedMonthOfPendingEntry(prisma, { ...source, source_type: waits_for });
    }
    if (!pending || !CLOSED_MONTH.test(pending.error_message)) return null;
    const day = (pending.event_payload as { entry_date?: string } | null)?.entry_date;
    return day
      ? new Date(day).toLocaleDateString('es-CO', { month: 'long', year: 'numeric', timeZone: 'UTC' })
      : null;
  } catch {
    return null;
  }
}
