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

/**
 * `revertedTo` is the subscription state after the failed/abandoned payment
 * was reverted (backend `reverted_to_state` or the reloaded `state`). From the
 * login, a revert to `trial` means the person kept the 14-day trial (P1), so
 * they get the same notice as from the onboarding.
 */
export function resolveCheckoutOutcome(
  origin: CheckoutOrigin | null,
  outcome: CheckoutOutcome,
  revertedTo: string | null = null,
): CheckoutOutcomeEffect {
  if (!origin) return UNCHANGED;
  if (outcome === 'approved') return { clearIntent: true, notice: null, navigateTo: null };
  if (origin === 'login') {
    if ((outcome === 'declined' || outcome === 'closed') && revertedTo === 'trial') {
      return {
        clearIntent: false,
        notice: { severity: 'warning', message: ONBOARDING_PAYMENT_FAILED_NOTICE },
        navigateTo: '/admin',
      };
    }
    return UNCHANGED;
  }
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
