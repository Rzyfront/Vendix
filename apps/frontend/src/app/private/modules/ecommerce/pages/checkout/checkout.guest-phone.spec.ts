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
 * El invitado ya da su celular en «Tus datos»: la dirección no lo repite. Con
 * sesión no hay «Tus datos», así que la dirección nueva conserva «Teléfono».
 * Se dibuja la plantilla real del paso 1 con los hijos sin resolver.
 */
describe('CheckoutComponent — teléfono de la dirección nueva', () => {
  const render = async (authenticated: boolean): Promise<HTMLElement> => {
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
    cmp.is_authenticated.set(authenticated);
    cmp.is_loading.set(false);
    cmp.use_new_address.set(true);
    cmp.selected_delivery.set('home');
    await fixture.whenStable();
    return fixture.nativeElement;
  };

  const field = (root: HTMLElement, name: string) => root.querySelector(`[formcontrolname="${name}"]`);

  it('sin sesión: la dirección no muestra Teléfono y sí «Tus datos»', async () => {
    const root = await render(false);
    expect(field(root, 'address_line1')).not.toBeNull();
    expect(root.querySelector('app-guest-checkout-form')).not.toBeNull();
    expect(field(root, 'phone_number')).toBeNull();
  });

  it('con sesión: la dirección nueva conserva Teléfono y no hay «Tus datos»', async () => {
    const root = await render(true);
    expect(root.querySelector('app-guest-checkout-form')).toBeNull();
    expect(field(root, 'phone_number')).not.toBeNull();
  });
});
