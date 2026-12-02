/**
 * S7 — what the checkout does with the payment outcome depending on where the
 * person came from (`?from=`). Pure so it can be tested without the widget.
 */
export type CheckoutOrigin = 'onboarding' | 'login';
export type CheckoutOutcome = 'approved' | 'declined' | 'pending' | 'closed';

export interface CheckoutOutcomeEffect {
  /** Forget the plan the visitor chose before signing up (local + server). */
  clearIntent: boolean;
  /** Notice to show; null keeps the checkout's existing messages. */
  notice: { severity: 'warning' | 'info'; message: string } | null;
  /** Where to send the person; null keeps the existing navigation. */
  navigateTo: string | null;
}

export const ONBOARDING_PAYMENT_FAILED_NOTICE =
  'Tu pago no se completó. Entraste con la prueba gratis de 14 días; puedes reintentar el pago desde Suscripción.';

export const ONBOARDING_PAYMENT_PENDING_NOTICE =
  'Tu pago está en verificación. Mientras tanto usas la prueba gratis de 14 días; si no se confirma, podrás reintentar desde Suscripción.';

export function parseCheckoutOrigin(value: string | null | undefined): CheckoutOrigin | null {
  return value === 'onboarding' || value === 'login' ? value : null;
}

const UNCHANGED: CheckoutOutcomeEffect = { clearIntent: false, notice: null, navigateTo: null };

export function resolveCheckoutOutcome(
  origin: CheckoutOrigin | null,
  outcome: CheckoutOutcome,
): CheckoutOutcomeEffect {
  if (!origin) return UNCHANGED;
  if (outcome === 'approved') return { clearIntent: true, notice: null, navigateTo: null };
  if (origin !== 'onboarding') return UNCHANGED;
  if (outcome === 'pending') {
    return {
      clearIntent: false,
      notice: { severity: 'info', message: ONBOARDING_PAYMENT_PENDING_NOTICE },
      navigateTo: '/admin',
    };
  }
  return {
    clearIntent: false,
    notice: { severity: 'warning', message: ONBOARDING_PAYMENT_FAILED_NOTICE },
    navigateTo: '/admin',
  };
}
