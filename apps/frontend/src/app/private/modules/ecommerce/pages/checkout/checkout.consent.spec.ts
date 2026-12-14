import { of } from 'rxjs';
import { ConsentToggle } from '../../../../../shared/constants/marketing-consent.constants';
import { CheckoutComponent } from './checkout.component';

/**
 * QUI-1217 H1 — a signed-in buyer who unsubscribed («BAJA») and checks out
 * without touching the toggles stays unsubscribed: the toggles show the saved
 * permission and only what the buyer changes is sent.
 */
describe('CheckoutComponent — permisos del comprador con sesión (QUI-1217)', () => {
  const host = (profile: Record<string, unknown>) => {
    const h: any = Object.create(CheckoutComponent.prototype);
    Object.assign(h, {
      contact_consent: new ConsentToggle(),
      smart_ads_consent: new ConsentToggle(),
      destroyRef: { onDestroy: () => () => undefined },
      account_service: { getProfile: () => of({ success: true, data: profile }) },
    });
    return h;
  };

  it('muestra apagado el permiso de quien se dio de baja y no lo envía si no lo toca', () => {
    const h = host({ contact_consent: false, smart_ads_consent: true });
    h.loadSavedConsent();
    expect(h.contact_consent.value()).toBeFalse();
    expect(h.smart_ads_consent.value()).toBeTrue();
    expect(h.consentPayload()).toEqual({});
  });

  it('envía solo el permiso que el comprador cambió', () => {
    const h = host({ contact_consent: false, smart_ads_consent: true });
    h.loadSavedConsent();
    h.contact_consent.set(true);
    expect(h.consentPayload()).toEqual({ contact_consent: true });
  });

  it('no pisa un interruptor que el comprador ya tocó antes de cargar el perfil', () => {
    const h = host({ contact_consent: true, smart_ads_consent: true });
    h.contact_consent.set(false);
    h.loadSavedConsent();
    expect(h.contact_consent.value()).toBeFalse();
    expect(h.consentPayload()).toEqual({ contact_consent: false });
  });
});
