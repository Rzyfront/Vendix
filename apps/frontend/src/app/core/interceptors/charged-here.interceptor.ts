import { HttpInterceptorFn, HttpRequest, HttpResponse } from '@angular/common/http';
import { inject } from '@angular/core';
import { tap } from 'rxjs';
import { ChargedHereService } from '../services/payment-voice/charged-here.service';

/** Cobros de una orden que ya existe: su número va en la dirección. */
const ORDER_CHARGE = /\/store\/orders\/(\d+)\/(?:flow\/(?:pay|credit-payment)|split\/accounts\/\d+\/pay)(?:\?|$)/;
/** Cobros del POS y de la mesa (la orden viene en la respuesta) y de una orden guardada. */
const SALE_CHARGE = /\/store\/payments(\/(?:pos|with-order))?(?:\?|$)/;

interface SaleResponse {
  order?: { id?: unknown };
  payment?: unknown;
  payments?: unknown[];
}

/** La orden que acaba de cobrar este equipo, o `null` si no fue un cobro. */
export function chargedOrderId(req: HttpRequest<unknown>, body: unknown): number | null {
  if (req.method !== 'POST') return null;
  const direct = ORDER_CHARGE.exec(req.url);
  if (direct) return Number(direct[1]);
  const sale = SALE_CHARGE.exec(req.url);
  if (!sale) return null;
  const data = (body as { data?: SaleResponse } | null)?.data;
  // Guardar un borrador usa la dirección del POS, pero no registra un pago.
  if (sale[1] && !data?.payment && !data?.payments?.length) return null;
  const id = Number(sale[1] ? data?.order?.id : (req.body as { orderId?: unknown } | null)?.orderId);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** QUI-1465 — recuerda qué órdenes se cobraron en este equipo, para anunciar aquí su pago. */
export const chargedHereInterceptor: HttpInterceptorFn = (req, next) => {
  if (req.method !== 'POST' || !(ORDER_CHARGE.test(req.url) || SALE_CHARGE.test(req.url))) return next(req);
  const here = inject(ChargedHereService);
  return next(req).pipe(
    tap((event) => {
      if (!(event instanceof HttpResponse)) return;
      const orderId = chargedOrderId(req, event.body);
      if (orderId !== null) here.remember(orderId);
    }),
  );
};
