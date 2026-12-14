import { signal } from '@angular/core';
import { FormControl, FormGroup } from '@angular/forms';
import { CheckoutComponent } from './checkout.component';
import { GuestCheckoutDataModalComponent } from '../../components/guest-checkout-data-modal/guest-checkout-data-modal.component';
import { GuestCheckoutFormComponent } from '../../components/guest-checkout-form/guest-checkout-form.component';

/**
 * QUI-1227 · S4 (decisión 12): el invitado pide o reserva sin ventana. Sus
 * datos se leen del formulario del paso 1; si faltan, el checkout vuelve al
 * paso 1 y señala los campos en vez de abrir un modal.
 */
describe('CheckoutComponent — invitado sin ventana (QUI-1227)', () => {
  const host = (opts: { authenticated?: boolean; valid?: boolean; step?: number }) => {
    const form = {
      validate: jasmine.createSpy('validate').and.returnValue(opts.valid ?? true),
      value: jasmine.createSpy('value').and.returnValue({ first_name: 'Ana', phone: '3001234567' }),
    };
    const h: any = Object.create(CheckoutComponent.prototype);
    Object.assign(h, {
      is_authenticated: signal(opts.authenticated ?? false),
      guestForm: () => form,
      step: signal(opts.step ?? 1),
      error_message: signal(''),
      toast: { warning: jasmine.createSpy('warning') },
      host: { nativeElement: document.createElement('div') },
      guest_checkout_data: null,
      last_guest_phone: '',
      address_form: new FormGroup({ phone_number: new FormControl('') }),
    });
    return { h, form };
  };

  it('con sesión no pide datos de invitado', () => {
    const { h, form } = host({ authenticated: true });
    expect(h.collectGuestData()).toBeTrue();
    expect(form.validate).not.toHaveBeenCalled();
  });

  it('invitado con nombre y número: sigue y guarda sus datos para el pedido', () => {
    const { h } = host({ valid: true, step: 3 });
    expect(h.collectGuestData()).toBeTrue();
    expect(h.guest_checkout_data).toEqual({ first_name: 'Ana', phone: '3001234567' });
    expect(h.toGuestCustomer(h.guest_checkout_data)).toEqual(
      jasmine.objectContaining({ first_name: 'Ana', phone: '3001234567' }),
    );
  });

  it('invitado sin datos al confirmar: vuelve al paso 1 con aviso, sin ventana', () => {
    const { h } = host({ valid: false, step: 3 });
    expect(h.collectGuestData()).toBeFalse();
    expect(h.step()).toBe(1);
    expect(h.toast.warning).toHaveBeenCalled();
    expect(h.error_message()).toBe('Completa tus datos para continuar.');
    expect(h.guest_checkout_data).toBeNull();
  });

  it('confirmar un pedido de invitado sin datos no lo envía', () => {
    const { h, form } = host({ valid: false, step: 3 });
    Object.assign(h, {
      plan_quote_errors: signal({}),
      plan_quote_loading: signal(false),
      plan_items_needing_booking: () => [],
      selected_payment_method_id: () => 1,
      is_submitting: signal(false),
      missingScheduleForOptions: () => null,
      requiresPaymentReceipt: () => false,
    });
    Object.defineProperty(h, 'cartHasBookableServices', { get: () => false });
    h.placeOrder();
    expect(form.validate).toHaveBeenCalled();
    expect(h.is_submitting()).toBeFalse();
    expect(h.step()).toBe(1);
  });

  it('la razón social viaja en guest_customer', () => {
    const { h } = host({});
    expect(h.toGuestCustomer({ first_name: 'Ana', legal_name: 'Comercial Andina SAS' })).toEqual(
      jasmine.objectContaining({ legal_name: 'Comercial Andina SAS' }),
    );
  });

  it('prellena el teléfono de la entrega con el número del invitado sin pisar uno escrito', () => {
    const { h } = host({});
    h.onGuestPhoneChange('300');
    h.onGuestPhoneChange('3001234567');
    expect(h.address_form.get('phone_number').value).toBe('3001234567');
    h.address_form.get('phone_number').setValue('3110000000');
    h.onGuestPhoneChange('3009999999');
    expect(h.address_form.get('phone_number').value).toBe('3110000000');
  });

  it('el correo solo es obligatorio si el invitado agenda un horario, no por tener un servicio en el carrito', () => {
    const { h } = host({});
    let bookable = true;
    Object.defineProperty(h, 'cartHasBookableServices', { get: () => bookable });
    h.bookingSelections = signal(new Map());
    expect(h.guestRequiresEmail()).toBeFalse();
    h.bookingSelections.set(new Map([['1', {}]]));
    expect(h.guestRequiresEmail()).toBeTrue();
    bookable = false;
    expect(h.guestRequiresEmail()).toBeFalse();
  });

  it('la plantilla usa el formulario en línea y ya no monta la ventana de invitado', () => {
    const raw = (CheckoutComponent as any).ɵcmp.dependencies;
    const deps: unknown[] = (typeof raw === 'function' ? raw() : raw) ?? [];
    expect(deps).toContain(GuestCheckoutFormComponent);
    expect(deps).not.toContain(GuestCheckoutDataModalComponent);
  });
});
