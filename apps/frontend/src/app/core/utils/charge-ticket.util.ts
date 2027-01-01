import { Injector } from '@angular/core';
import { type Observable, catchError, firstValueFrom, of, timer } from 'rxjs';

import { ToastService } from '../../shared/components/toast/toast.service';
import { chargeMayBeLost } from './request-outcome.util';

/** El cobro que el servidor acaba de hacer con una acción aprobada por la persona. */
export interface ChargeTicketRef {
  order_id: number;
  payment_id?: number;
  /** El pago de la orden se registra después de responder. */
  await_payment?: boolean;
  /** Cobro en ruta: la orden se entrega, y factura, después de responder. */
  route?: 'settle' | 'close';
  /** `false`: sin tiquete de despacho (la remisión ya lo es). */
  dispatch?: boolean;
  /** `false`: este cobro no emite la factura; el ticket no la espera. */
  invoice?: boolean;
  /** Pago en línea por confirmar (`payment_id`): el ticket sale cuando se apruebe. */
  pending?: boolean;
  /** La misma petición cobró y despachó: el tiquete de despacho «Al vender» aún no ha salido. */
  shipped_now?: boolean;
  /** Cobro como venta del POS: factura al cobrar, aunque la orden lleve domicilio. */
  invoices_now?: boolean;
  /** Quedó una transferencia esperando al banco; `payment_id` dice cuál, si se sabe. */
  awaiting_transfer?: boolean;
}

/**
 * Cobros de una respuesta, o del JSON que devolvió una herramienta:
 * `ticket_cobro` o `tickets_cobro`, en la raíz o dentro de `data`. Uno por orden y pago.
 */
export function chargeTicketsOf(output: unknown): ChargeTicketRef[] {
  let value = output;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  type Charges = { ticket_cobro?: ChargeTicketRef; tickets_cobro?: ChargeTicketRef[] };
  const body = value as (Charges & { data?: Charges }) | null | undefined;
  const byCharge = new Map<string, ChargeTicketRef>();
  for (const source of [body, body?.data]) {
    for (const ticket of [...(source?.tickets_cobro ?? []), source?.ticket_cobro]) {
      if (!ticket?.order_id) continue;
      const key = `${ticket.order_id}:${ticket.payment_id ?? ''}`;
      if (!byCharge.has(key)) byCharge.set(key, ticket);
    }
  }
  return [...byCharge.values()];
}

/** Cómo quedó la acción aprobada: `idle`, nadie la ejecutó. */
export interface LostApproval {
  state: 'done' | 'running' | 'idle';
  output?: unknown;
}

/** Pausas entre lecturas: el servidor puede seguir aplicando lo aprobado. */
const LOST_APPROVAL_DELAYS_MS: readonly number[] = [0, 2000, 4000, 8000, 15_000, 30_000];

/**
 * Falló la respuesta de una acción aprobada, que pudo cobrar. `read` dice cómo quedó y
 * saca sus tickets; si no hay dónde leerlo, o no se supo, avisa. `since`: hora del equipo
 * al aprobar; lo que se pagó antes lo cobró otro equipo, que ya sacó su ticket. Nunca lanza.
 */
export async function recoverChargeTicket(
  injector: Injector,
  error: unknown,
  read?: () => Observable<LostApproval>,
  since?: number,
): Promise<void> {
  if (!chargeMayBeLost(error)) return;
  try {
    let last: LostApproval | null = null;
    for (const delay of read ? LOST_APPROVAL_DELAYS_MS : []) {
      if (delay) await firstValueFrom(timer(delay));
      last = await firstValueFrom(read!().pipe(catchError(() => of(null))));
      if (last?.state === 'done') return await printChargeTicket(injector, last.output, since);
    }
    if (last?.state === 'idle') return;
    const { SaleTicketAutoPrintService } = await import(
      '../../private/modules/store/pos/services/sale-ticket-auto-print.service'
    );
    await injector.get(SaleTicketAutoPrintService).warnLostApproval();
  } catch (reason) {
    console.warn('[Ticket al cobrar] No se pudo revisar la acción aprobada:', reason);
  }
}

/**
 * Saca el ticket del cobro. Solo para la respuesta en vivo de la acción: lo que
 * se vuelve a leer de una conversación no pasa por aquí. El motor de impresión
 * se carga al usarlo, para no entrar en el paquete inicial. `lostSince`: se perdió la
 * respuesta de lo aprobado a esa hora.
 */
export async function printChargeTicket(injector: Injector, output: unknown, lostSince?: number): Promise<void> {
  const tickets = chargeTicketsOf(output);
  if (!tickets.length) return;
  try {
    const { SaleTicketAutoPrintService } = await import(
      '../../private/modules/store/pos/services/sale-ticket-auto-print.service'
    );
    const printer = injector.get(SaleTicketAutoPrintService);
    // Se sabe cuándo se cobró. No: un abono de cartera, que no queda entre los pagos de la
    // orden, ni varias cuentas de la misma orden, donde una espera reemplazaría a la otra.
    const datable = ({ order_id, payment_id, invoice }: ChargeTicketRef) =>
      (!!payment_id || invoice !== false) && tickets.filter((other) => other.order_id === order_id).length === 1;
    await Promise.all(
      tickets.map(async (ticket) => {
        if (ticket.pending) {
          if (ticket.payment_id) {
            printer.trackPending(ticket.order_id, ticket.payment_id, { invoice: ticket.invoice });
          }
          return;
        }
        if (ticket.awaiting_transfer) printer.trackTransfer(ticket.order_id, ticket);
        await printer.afterCharge(ticket.order_id, {
          paymentId: ticket.payment_id,
          ...(ticket.await_payment && { awaitPayment: true }),
          ...(ticket.route && { route: ticket.route }),
          ...(ticket.dispatch === false && { dispatch: false }),
          ...(ticket.invoice === false && { invoice: false }),
          ...(ticket.shipped_now && { shippedNow: true }),
          ...(ticket.invoices_now && { invoicesNow: true }),
          ...(lostSince !== undefined && datable(ticket) && { uncertain: true, since: lostSince }),
        });
      }),
    );
  } catch (error) {
    console.warn('[Ticket al cobrar] No se pudo cargar la impresión:', error);
    injector
      .get(ToastService)
      .warning('El cobro quedó registrado, pero el ticket no se imprimió. Imprímelo desde la orden.');
  }
}
