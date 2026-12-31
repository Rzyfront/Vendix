import { Injector } from '@angular/core';

/** El cobro que el servidor acaba de hacer con una acción aprobada por la persona. */
export interface ChargeTicketRef {
  order_id: number;
  payment_id?: number;
  /** El pago de la orden se registra después de responder. */
  await_payment?: boolean;
}

/** `ticket_cobro` de una respuesta, o del JSON que devolvió una herramienta. */
export function chargeTicketOf(output: unknown): ChargeTicketRef | null {
  let value = output;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const body = value as {
    ticket_cobro?: ChargeTicketRef;
    data?: { ticket_cobro?: ChargeTicketRef };
  } | null;
  const ticket = body?.ticket_cobro ?? body?.data?.ticket_cobro;
  return ticket?.order_id ? ticket : null;
}

/**
 * Saca el ticket del cobro. Solo para la respuesta en vivo de la acción: lo que
 * se vuelve a leer de una conversación no pasa por aquí. El motor de impresión
 * se carga al usarlo, para no entrar en el paquete inicial.
 */
export async function printChargeTicket(injector: Injector, output: unknown): Promise<void> {
  // Un lote aprobado trae un ticket por cobro; una acción suelta, uno solo.
  const batch = (output as { tickets_cobro?: ChargeTicketRef[] } | null)?.tickets_cobro;
  const tickets = (batch?.map((ticket_cobro) => ({ ticket_cobro })) ?? [output])
    .map(chargeTicketOf)
    .filter((ticket) => ticket !== null);
  if (!tickets.length) return;
  try {
    const { SaleTicketAutoPrintService } = await import(
      '../../private/modules/store/pos/services/sale-ticket-auto-print.service'
    );
    const printer = injector.get(SaleTicketAutoPrintService);
    await Promise.all(
      tickets.map((ticket) =>
        printer.afterCharge(ticket.order_id, {
          paymentId: ticket.payment_id,
          ...(ticket.await_payment && { awaitPayment: true }),
        }),
      ),
    );
  } catch (error) {
    console.warn('[Ticket al cobrar] No se pudo cargar la impresión:', error);
  }
}
