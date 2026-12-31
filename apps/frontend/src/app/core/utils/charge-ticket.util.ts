import { Injector } from '@angular/core';

import { ToastService } from '../../shared/components/toast/toast.service';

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

/**
 * Saca el ticket del cobro. Solo para la respuesta en vivo de la acción: lo que
 * se vuelve a leer de una conversación no pasa por aquí. El motor de impresión
 * se carga al usarlo, para no entrar en el paquete inicial.
 */
export async function printChargeTicket(injector: Injector, output: unknown): Promise<void> {
  const tickets = chargeTicketsOf(output);
  if (!tickets.length) return;
  try {
    const { SaleTicketAutoPrintService } = await import(
      '../../private/modules/store/pos/services/sale-ticket-auto-print.service'
    );
    const printer = injector.get(SaleTicketAutoPrintService);
    await Promise.all(
      tickets.map(async (ticket) => {
        if (ticket.pending) {
          if (ticket.payment_id) printer.trackPending(ticket.order_id, ticket.payment_id);
          return;
        }
        await printer.afterCharge(ticket.order_id, {
          paymentId: ticket.payment_id,
          ...(ticket.await_payment && { awaitPayment: true }),
          ...(ticket.route && { route: ticket.route }),
          ...(ticket.dispatch === false && { dispatch: false }),
          ...(ticket.invoice === false && { invoice: false }),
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
