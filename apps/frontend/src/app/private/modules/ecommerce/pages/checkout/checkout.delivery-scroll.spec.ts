import { CommonModule } from '@angular/common';
import { NO_ERRORS_SCHEMA, Pipe, PipeTransform, Type, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { FormBuilder } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { AuthFacade } from '../../../../../core/store';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { CountryService } from '../../../../../services/country.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { WompiService } from '../../../../../shared/services/wompi.service';
import { AccountService } from '../../services/account.service';
import { CartService } from '../../services/cart.service';
import { CatalogService } from '../../services/catalog.service';
import { CheckoutService } from '../../services/checkout.service';
import { EcommerceBookingService } from '../../services/ecommerce-booking.service';
import { EcommerceProductOptionsService } from '../../services/ecommerce-product-options.service';
import { GeocodingService } from '../../services/geocoding.service';
import { GeolocationService } from '../../services/geolocation.service';
import { TableContextService } from '../../services/table-context.service';
import { CheckoutComponent } from './checkout.component';

@Pipe({ name: 'currency', standalone: true })
class CurrencyStubPipe implements PipeTransform {
  transform = String;
}

/** Servicio vacío: cada método responde `false`. */
const quiet = () =>
  new Proxy({}, {
    get: (_t, key) => {
      if (key === 'ngOnDestroy') return undefined;
      return key === 'getBookableItems' ? () => [] : () => false;
    },
  });

/**
 * Al tocar «Envío a domicilio», la dirección sube al inicio de la pantalla.
 * Se dibuja la plantilla real del paso 1 con los hijos sin resolver.
 */
describe('CheckoutComponent — al elegir domicilio se muestra la dirección', () => {
  const render = async () => {
    spyOn(CheckoutComponent.prototype, 'ngOnInit');
    const services: Type<unknown>[] = [
      ActivatedRoute, Router, ToastService, CurrencyFormatService, WompiService, AuthFacade,
      AccountService, CartService, CatalogService, CheckoutService, EcommerceBookingService,
      GeocodingService, GeolocationService, TableContextService, EcommerceProductOptionsService,
    ];
    TestBed.configureTestingModule({
      imports: [CheckoutComponent],
      providers: [
        provideZonelessChangeDetection(),
        FormBuilder,
        ...services.map((provide) => ({ provide, useValue: quiet() })),
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => null } },
        { provide: CountryService, useValue: { getCountries: () => [] } },
      ],
    });
    TestBed.overrideComponent(CheckoutComponent, {
      set: { imports: [CommonModule, CurrencyStubPipe], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(CheckoutComponent);
    const cmp = fixture.componentInstance;
    spyOn(cmp, 'loadPaymentMethods' as never);
    cmp.is_loading.set(false);
    cmp.loading_delivery_options.set(false);
    cmp.delivery_options.set([{ delivery_type: 'home' }, { delivery_type: 'pickup' }] as never);
    await fixture.whenStable();
    const root = fixture.nativeElement as HTMLElement;
    const card = (label: string) => root.querySelector<HTMLElement>(`.payment-card[aria-label="${label}"]`)!;
    const settle = async () => {
      await fixture.whenStable();
      await new Promise((done) => setTimeout(done, 20));
    };
    return { cmp, root, card, settle };
  };

  let scroll: jasmine.Spy;
  beforeEach(() => (scroll = spyOn(Element.prototype, 'scrollIntoView')));

  it('tocar «Envío a domicilio» sube «Dirección de Envío» al inicio y le da el foco', async () => {
    const { cmp, card, settle } = await render();
    card('Envío a domicilio').click();
    await settle();
    expect(cmp.selected_delivery()).toBe('home');
    expect(scroll).toHaveBeenCalledTimes(1);
    const title = scroll.calls.first().object as HTMLElement;
    expect(title.textContent).toContain('Dirección de Envío');
    expect(scroll.calls.first().args[0].block).toBe('start');
    expect(document.activeElement).toBe(title);
  });

  it('volver a tocar domicilio con el selector abierto también la sube', async () => {
    const { cmp, card, settle } = await render();
    cmp.selected_delivery.set('home');
    cmp.deliveryPickerOpen.set(true);
    await settle();
    card('Envío a domicilio').click();
    await settle();
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it('la preselección automática y «Recoger en tienda» no mueven la página', async () => {
    const { cmp, card, settle } = await render();
    spyOn(cmp, 'preparePickupQuote' as never).and.returnValue(Promise.resolve() as never);
    card('Recoger en tienda').click();
    await settle();
    cmp.selectDelivery('home');
    await settle();
    expect(scroll).not.toHaveBeenCalled();
  });

  it('sin forma de entrega, «Continuar» lo dice y lleva a las opciones', async () => {
    const { cmp, settle } = await render();
    expect(cmp.primaryAction().disabled).toBeFalse();
    await cmp.nextStep();
    await settle();
    expect(cmp.error_message()).toBe('Elige cómo quieres recibir tu pedido.');
    expect((scroll.calls.first().object as HTMLElement).classList).toContain('delivery-cards');
    expect(cmp.step()).toBe(1);
  });

  it('domicilio sin dirección: «Continuar» sigue activo, dice qué falta y no avanza', async () => {
    const { cmp, settle } = await render();
    cmp.use_new_address.set(true);
    cmp.selectDelivery('home');
    await settle();
    expect(cmp.primaryAction().disabled).toBeFalse();
    await cmp.nextStep();
    expect(cmp.error_message()).toMatch(/dirección/i);
    expect(cmp.step()).toBe(1);
  });

  it('con varias tarifas sin elegir pide el envío antes que el pago', async () => {
    const { cmp, settle } = await render();
    cmp.selected_delivery.set('home');
    cmp.shipping_options.set([{ id: 1 }, { id: 2 }] as never);
    cmp.step.set(cmp.paymentStep);
    await settle();
    expect(cmp.primaryAction().disabled).toBeFalse();
    await cmp.nextStep();
    expect(cmp.error_message()).toBe('Elige el envío para continuar.');
    expect(cmp.step()).toBe(cmp.paymentStep);
  });
});
