type PendingCharge = {
  state?: string | null;
  gateway_response?: unknown;
  store_payment_method?: {
    system_payment_method?: { type?: string | null; processing_mode?: string | null } | null;
  } | null;
};

/** El cupón ya usó todos sus cupos: el confirmador no deja cobrar la orden. */
export function isCouponExhausted(coupon: { current_uses: number; max_uses?: number | null }): boolean {
  return coupon.max_uses != null && coupon.current_uses >= coupon.max_uses;
}

/** Contra entrega todavía sin recibir: ninguna confirmación puede darlo por cobrado. */
export function isPendingOnDelivery(payment: PendingCharge): boolean {
  return (
    payment.state === 'pending' &&
    payment.store_payment_method?.system_payment_method?.processing_mode === 'ON_DELIVERY'
  );
}

/** Cobro digital reservado: solo lo confirman el monedero o la pasarela. */
export function isPendingDigitalCharge(payment: PendingCharge): boolean {
  return (
    payment.state === 'pending' &&
    (payment.gateway_response as Record<string, unknown> | null)?.payment_type === 'online' &&
    ['wallet', 'wompi'].includes(payment.store_payment_method?.system_payment_method?.type ?? '')
  );
}
