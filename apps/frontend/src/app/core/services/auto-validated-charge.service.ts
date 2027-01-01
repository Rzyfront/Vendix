import { Injectable } from '@angular/core';
import { Subject } from 'rxjs';

import type { ChargeTicketRef } from '../utils/charge-ticket.util';

/** Mensaje en vivo: el asistente validó una transferencia y su orden quedó cobrada. */
export const PAYMENT_AUTO_VALIDATED_EVENT = 'payment.auto_validated';

/**
 * Lleva esa señal del canal en vivo al ticket de venta sin cargar el motor de impresión
 * al abrir el panel: solo la escucha el equipo que cobró una transferencia.
 */
@Injectable({ providedIn: 'root' })
export class AutoValidatedChargeService {
  private readonly charges = new Subject<ChargeTicketRef>();
  readonly charges$ = this.charges.asObservable();

  /** `true` si el mensaje era esta señal: no es un aviso de la campana. */
  receive(data: unknown): boolean {
    const signal = data as { type?: unknown; ticket?: ChargeTicketRef } | null | undefined;
    if (signal?.type !== PAYMENT_AUTO_VALIDATED_EVENT) return false;
    if (signal.ticket?.order_id) this.charges.next(signal.ticket);
    return true;
  }
}
