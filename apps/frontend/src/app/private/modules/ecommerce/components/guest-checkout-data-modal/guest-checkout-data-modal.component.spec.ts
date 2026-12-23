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

  it('sin tocar los interruptores no envía permisos: el cliente queda «sin dato» (decisión 7C)', () => {
    component.form.patchValue({ first_name: 'Ana', phone: '3001234567' });
    component.continueWithData();
    expect(component.contactConsent.value()).toBeTrue();
    expect(emitted[0]).toEqual(
      jasmine.objectContaining({ first_name: 'Ana', phone: '3001234567' }),
    );
    expect(emitted[0]).not.toEqual(jasmine.objectContaining({ contact_consent: jasmine.anything() }));
    expect(emitted[0]).not.toEqual(jasmine.objectContaining({ smart_ads_consent: jasmine.anything() }));
  });

  it('respeta los permisos que el invitado desmarca', () => {
    component.form.patchValue({ first_name: 'Ana' });
    component.contactConsent.set(false);
    component.smartAdsConsent.set(false);
    component.continueWithData();
    expect(emitted[0]?.contact_consent).toBeFalse();
    expect(emitted[0]?.smart_ads_consent).toBeFalse();
  });

  it('al reabrir el modal los permisos vuelven al valor por defecto y sin tocar', () => {
    component.contactConsent.set(false);
    component.open();
    expect(component.contactConsent.value()).toBeTrue();
    expect(component.contactConsent.touched()).toBeFalse();
  });
});

/**
 * PR #2011 r5 M1 · Como invitado que pide por WhatsApp desde el carrito,
 * quiero que la ventana «Tus datos» me pida el celular y no me deje confirmar
 * sin uno válido, para que el pedido no falle después en el servidor.
 */
describe('GuestCheckoutDataModalComponent · celular obligatorio (requirePhone)', () => {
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
    fixture.componentRef.setInput('requirePhone', true);
    component = fixture.componentInstance;
    emitted = [];
    component.completed.subscribe((data) => emitted.push(data));
    component.open();
  });

  it('sin celular no emite y marca el campo', () => {
    component.form.patchValue({ first_name: 'Ana' });
    expect(component.canSubmit()).toBeFalse();
    expect(component.phoneError()).toBeUndefined();
    component.continueWithData();
    expect(emitted).toEqual([]);
    expect(component.isOpen()).toBeTrue();
    expect(component.phoneError()).toBe('El celular es obligatorio para pedir por WhatsApp');
  });

  it('celular con menos de 7 dígitos: error en el campo y no emite', () => {
    component.form.patchValue({ first_name: 'Ana', phone: '12-34' });
    expect(component.phoneError()).toBe('Escribe un celular válido (al menos 7 dígitos)');
    expect(component.canSubmit()).toBeFalse();
    component.continueWithData();
    expect(emitted).toEqual([]);
  });

  it('correo mal escrito: no emite (el servidor lo rechazaría)', () => {
    component.form.patchValue({ first_name: 'Ana', phone: '3001234567', email: 'ana@' });
    expect(component.emailError()).toBe('Escribe un correo válido o déjalo vacío');
    component.continueWithData();
    expect(emitted).toEqual([]);
  });

  it('nombre y celular válidos: emite y cierra', () => {
    component.form.patchValue({ first_name: 'Ana', phone: '+57 300 123 4567' });
    expect(component.canSubmit()).toBeTrue();
    component.continueWithData();
    expect(emitted[0]).toEqual(
      jasmine.objectContaining({ first_name: 'Ana', phone: '+57 300 123 4567' }),
    );
    expect(component.isOpen()).toBeFalse();
  });

  it('sin la bandera el celular sigue opcional (otros flujos intactos)', async () => {
    const fixture = TestBed.createComponent(GuestCheckoutDataModalComponent);
    const plain = fixture.componentInstance;
    const out: Array<GuestCheckoutData | null> = [];
    plain.completed.subscribe((d) => out.push(d));
    plain.open();
    plain.form.patchValue({ first_name: 'Ana' });
    expect(plain.canSubmit()).toBeTrue();
    plain.continueWithData();
    expect(out[0]).toEqual(jasmine.objectContaining({ first_name: 'Ana' }));
  });
});
