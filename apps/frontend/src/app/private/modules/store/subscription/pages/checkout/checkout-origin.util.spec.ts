import {
  ONBOARDING_PAYMENT_FAILED_NOTICE,
  ONBOARDING_PAYMENT_PENDING_NOTICE,
  parseCheckoutOrigin,
  resolveCheckoutOutcome,
} from './checkout-origin.util';

describe('resolveCheckoutOutcome (S7)', () => {
  it('from=onboarding: declined and closed show the failed notice and go to the panel', () => {
    for (const outcome of ['declined', 'closed'] as const) {
      expect(resolveCheckoutOutcome('onboarding', outcome)).toEqual({
        clearIntent: false,
        notice: {
          severity: 'warning',
          message:
            'Tu pago no se completó. Entraste con la prueba gratis de 14 días; puedes reintentar el pago desde Suscripción.',
        },
        navigateTo: '/admin',
      });
    }
    expect(ONBOARDING_PAYMENT_FAILED_NOTICE).toContain('Tu pago no se completó.');
  });

  it('from=onboarding: pending shows the verification notice and goes to the panel', () => {
    const effect = resolveCheckoutOutcome('onboarding', 'pending');
    expect(effect.notice?.message).toBe(
      'Tu pago está en verificación. Mientras tanto usas la prueba gratis de 14 días; si no se confirma, podrás reintentar desde Suscripción.',
    );
    expect(effect.navigateTo).toBe('/admin');
    expect(ONBOARDING_PAYMENT_PENDING_NOTICE).toBe(effect.notice!.message);
  });

  it('approved from onboarding or login clears the intent without touching the existing flow', () => {
    for (const origin of ['onboarding', 'login'] as const) {
      expect(resolveCheckoutOutcome(origin, 'approved')).toEqual({
        clearIntent: true,
        notice: null,
        navigateTo: null,
      });
    }
  });

  it('from=login keeps the existing behavior for declined/closed/pending', () => {
    for (const outcome of ['declined', 'closed', 'pending'] as const) {
      expect(resolveCheckoutOutcome('login', outcome)).toEqual({
        clearIntent: false,
        notice: null,
        navigateTo: null,
      });
    }
  });

  it('from=login: a declined/closed payment reverted to the trial shows the trial notice (P1)', () => {
    for (const outcome of ['declined', 'closed'] as const) {
      expect(resolveCheckoutOutcome('login', outcome, 'trial')).toEqual({
        clearIntent: false,
        notice: {
          severity: 'warning',
          message:
            'Tu pago no se completó. Entraste con la prueba gratis de 14 días; puedes reintentar el pago desde Suscripción.',
        },
        navigateTo: '/admin',
      });
    }
  });

  it('from=login: a revert to another state keeps the existing toasts', () => {
    for (const revertedTo of ['active', 'cancelled', null]) {
      expect(resolveCheckoutOutcome('login', 'declined', revertedTo)).toEqual({
        clearIntent: false,
        notice: null,
        navigateTo: null,
      });
    }
  });

  it('without `from` nothing changes: no notice, no navigation, intent untouched', () => {
    for (const outcome of ['approved', 'declined', 'pending', 'closed'] as const) {
      expect(resolveCheckoutOutcome(parseCheckoutOrigin(null), outcome)).toEqual({
        clearIntent: false,
        notice: null,
        navigateTo: null,
      });
    }
    expect(parseCheckoutOrigin('whatever')).toBeNull();
  });
});
