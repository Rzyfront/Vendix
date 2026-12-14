import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import {
  GuestCheckoutData,
  GuestCheckoutDataModalComponent,
} from './guest-checkout-data-modal.component';

/** QUI-1217 · S1: el invitado marca los permisos en el checkout. */
describe('GuestCheckoutDataModalComponent · permisos', () => {
  let component: GuestCheckoutDataModalComponent;
  let emitted: Array<GuestCheckoutData | null>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [GuestCheckoutDataModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CurrencyFormatService, useValue: {} },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(GuestCheckoutDataModalComponent);
    component = fixture.componentInstance;
    emitted = [];
    component.completed.subscribe((data) => emitted.push(data));
    component.open();
  });

  it('envía ambos permisos aceptados por defecto junto con los datos', () => {
    component.form.patchValue({ first_name: 'Ana', phone: '3001234567' });
    component.continueWithData();
    expect(emitted[0]).toEqual(
      jasmine.objectContaining({
        first_name: 'Ana',
        phone: '3001234567',
        contact_consent: true,
        smart_ads_consent: true,
      }),
    );
  });

  it('respeta los permisos que el invitado desmarca', () => {
    component.form.patchValue({ first_name: 'Ana' });
    component.contactConsent.set(false);
    component.smartAdsConsent.set(false);
    component.continueWithData();
    expect(emitted[0]?.contact_consent).toBeFalse();
    expect(emitted[0]?.smart_ads_consent).toBeFalse();
  });

  it('al reabrir el modal los permisos vuelven al valor por defecto', () => {
    component.contactConsent.set(false);
    component.open();
    expect(component.contactConsent()).toBeTrue();
  });
});
