import { HttpInterceptorFn, HttpRequest, HttpResponse } from '@angular/common/http';
import { inject } from '@angular/core';
import { finalize, tap } from 'rxjs';
import { ChargedHereService, type ChargedKey } from '../services/payment-voice/charged-here.service';

/** Cobros de una orden que ya existe: su número va en la dirección. */
const ORDER_CHARGE = /\/store\/orders\/(\d+)\/(?:flow\/(?:pay|credit-payment)|split\/accounts\/\d+\/pay)(?:\?|$)/;
/** Cobros del POS y de la mesa (la orden viene en la respuesta) y de una orden guardada. */
const SALE_CHARGE = /\/store\/payments(\/(?:pos|with-order))?(?:\?|$)/;
/** Confirmar aquí lo que pidió un comensal, una cuenta dividida o una solicitud de pago. */
const PAYMENT_CONFIRM =
  /\/store\/(?:(?:table-sessions\/\d+|orders\/\d+\/split\/accounts\/\d+)\/payments|(payment-requests))\/(\d+)\/confirm(?:\?|$)/;
/**
 * Validar en Pagos una solicitud o un anticipo, solo o con su aviso del banco. Los
 * pagos de una orden no: suenan en su caja o en el equipo que anuncia todo.
 */
const REQUEST_VALIDATE = /\/store\/payment-center\/payments\/payment_request(?::|%3A)(\d+)\/validate(?:\?|$)/i;
/** También lo que se aplica desde Vex: el pago va en el cuerpo. */
const NOTICE_LINK = /\/store\/(?:payment-center\/notices\/\d+\/link|payment-checks\/\d+\/apply)(?:\?|$)/;
const REQUEST_REF = /^payment_request:\d+$/;
const CHARGES = [ORDER_CHARGE, SALE_CHARGE, PAYMENT_CONFIRM, REQUEST_VALIDATE, NOTICE_LINK];

interface SaleResponse {
  order?: { id?: unknown };
  payment?: unknown;
  payments?: unknown[];
}

/** La orden (o el pago) que acaba de cobrar este equipo, o `null` si no fue un cobro. */
export function chargedKey(req: HttpRequest<unknown>, body: unknown): ChargedKey | null {
  if (req.method !== 'POST') return null;
  const confirmed = PAYMENT_CONFIRM.exec(req.url);
  if (confirmed) return `${confirmed[1] ? 'payment_request' : 'order_payment'}:${confirmed[2]}`;
  const validated = REQUEST_VALIDATE.exec(req.url);
  if (validated) return `payment_request:${validated[1]}`;
  if (NOTICE_LINK.test(req.url)) {
    const ref = (req.body as { payment_ref?: unknown } | null)?.payment_ref;
    return typeof ref === 'string' && REQUEST_REF.test(ref) ? ref : null;
  }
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

/** QUI-1465 — recuerda qué se cobró en este equipo, para anunciar aquí su pago. */
export const chargedHereInterceptor: HttpInterceptorFn = (req, next) => {
  if (req.method !== 'POST' || !CHARGES.some((url) => url.test(req.url))) {
    return next(req);
  }
  const here = inject(ChargedHereService);
  const done = here.begin();
  return next(req).pipe(
    tap((event) => {
      if (!(event instanceof HttpResponse)) return;
      const key = chargedKey(req, event.body);
      if (key !== null) here.remember(key);
    }),
    finalize(done),
  );
};
