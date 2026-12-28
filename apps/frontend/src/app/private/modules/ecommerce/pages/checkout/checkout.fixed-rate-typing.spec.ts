import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { provideMockStore } from '@ngrx/store/testing';
import { Observable, of, Subject, throwError } from 'rxjs';

import { AuthFacade, TenantFacade } from '../../../../../core/store';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { CountryService } from '../../../../../services/country.service';
import { AccountService } from '../../services/account.service';
import { Cart, CartItem, CartService } from '../../services/cart.service';
import { CheckoutService } from '../../services/checkout.service';
import { CheckoutComponent } from './checkout.component';

const item = {
  id: 1,
  line_key: '10:0:0',
  product_id: 10,
  product_variant_id: null,
  quantity: 1,
  unit_price: 5000,
  total_price: 5000,
  product: {
    name: 'Coronita',
    slug: 'coronita',
    sku: 'RB-CER-006',
    image_url: null,
    final_price: 5000,
    product_type: 'physical',
  },
} as unknown as CartItem;

/** `delivery-options` de Ricolino en producción (2026-12-20): solo tarifa fija. */
const FIXED_RATE_OPTIONS = [
  { method_id: 125, method_name: 'Recoger en tienda', delivery_type: 'pickup', requires_location: false },
  { method_id: 126, method_name: 'Envio a domicilio', delivery_type: 'other', requires_location: false },
];

/** `POST /shipping/calculate` de Ricolino: retiro $0 y domicilio fijo $5.000. */
const QUOTE = [
  { id: 185, method_id: 125, method_type: 'pickup', name: 'Recoger en tienda', cost: 0 },
  { id: 183, method_id: 126, method_type: 'custom', name: 'Envio a domicilio', cost: 5000 },
];

const RIOHACHA = {
  country_code: 'CO',
  state_province: 'La Guajira',
  city: 'Riohacha',
  address_line1: 'Calle 15 # 10-20',
};

/**
 * Hotfix (Rafael, 2026-12-20, ricolino-shop): con tarifa local FIJA el
 * invitado llenaba su dirección y la barra se quedaba en «Calculando la tarifa
 * de envío para tu ubicación…» con «Continuar» apagado para siempre.
 *
 * Como cliente invitado en la tienda en línea con tarifa fija, quiero que al
 * escribir mi dirección aparezca el precio fijo del domicilio para poder
 * continuar con mi pedido.
 */
describe('CheckoutComponent — tarifa fija: escribir la dirección cotiza y deja continuar', () => {
  let fixture: ComponentFixture<CheckoutComponent>;
  let cmp: CheckoutComponent;
  let estimates: jasmine.Spy<(address: unknown) => Observable<unknown>>;

  const cart = { id: 1, currency: 'COP', subtotal: 5000, item_count: 1, items: [item] } as Cart;

  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
  };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Más que el debounce de 600 ms del effect de recotización. */
  const afterDebounce = async () => {
    await wait(750);
    await settle();
  };

  beforeEach(async () => {
    spyOn(window, 'scrollTo');
    estimates = jasmine.createSpy('getShippingEstimates').and.returnValue(of(QUOTE));
    TestBed.configureTestingModule({
      imports: [CheckoutComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        provideMockStore({ initialState: {} }),
        // Sin red: el servicio real consulta api-colombia.com y, si la respuesta
        // llega con la calle ya escrita, reinicia el plazo de la cotización.
        {
          provide: CountryService,
          useValue: {
            getCountries: () => [],
            getDepartments: async () => [{ id: 44, name: 'La Guajira' }],
            getCitiesByDepartment: async () => [{ id: 44001, name: 'Riohacha', departmentId: 44 }],
          },
        },
        { provide: ActivatedRoute, useValue: { queryParamMap: of(convertToParamMap({})) } },
        {
          provide: CartService,
          useValue: {
            cart$: of(cart),
            cart: signal(cart),
            getCart: () => of(cart),
            getShippingEstimates: estimates,
            hasOnlyServices: () => false,
            hasPhysicalItems: () => true,
            hasBookableServices: () => false,
            getBookableItems: () => [],
          },
        },
        {
          provide: CheckoutService,
          useValue: {
            getInvoicingEligibility: () => of({ invoicing_enabled: false }),
            getPaymentMethods: () => of({ success: true, data: [] }),
            getDeliveryOptions: () => of({ success: true, data: FIXED_RATE_OPTIONS }),
            getAddressScope: () => of({ success: true, data: null }),
            requiresPaymentReceiptFor: () => false,
          },
        },
        {
          provide: AccountService,
          useValue: {
            getAddresses: () => of({ success: true, data: [] }),
            getProfile: () => of({ success: true, data: null }),
          },
        },
        {
          provide: AuthFacade,
          useValue: { isAuthenticated$: of(false), isAuthenticated: () => false, user$: of(null) },
        },
        {
          provide: TenantFacade,
          useValue: {
            domainConfig$: of(null),
            getCurrentDomainConfig: () => ({ customConfig: { ecommerce: { checkout: {} } } }),
            getCurrentStore: () => null,
            getCurrentTenantConfig: () => null,
          },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencyCode: signal('COP'),
            currencySymbol: signal('$'),
            currencyDecimals: signal(0),
            format: (v: number) => `$${v}`,
            loadCurrency: () => undefined,
          },
        },
      ],
    });
    fixture = TestBed.createComponent(CheckoutComponent);
    cmp = fixture.componentInstance;
    await settle();

    // Riohacha viene fija (la tienda solo entrega ahí); los catálogos de
    // api-colombia no participan de este caso.
    spyOn(cmp as never, 'mapFormToCalcAddress').and.callFake((() => ({ ...RIOHACHA })) as never);
    cmp.delivery_options.set(FIXED_RATE_OPTIONS as never);
    cmp.selectDelivery('home');
    cmp.use_new_address.set(true);
    const form = cmp.address_form;
    form.get('state_province')!.enable();
    form.get('city')!.enable();
    form.patchValue({ state_province: '44', city: '44001', phone_number: '3001234567' });
    await settle();
    // Deja pasar el debounce (300 ms) del cambio de ciudad: en producción la
    // ciudad ya viene fija antes de escribir la calle.
    await wait(400);
    await settle();
    estimates.calls.reset();
  });

  /** Escribe la calle tecla por tecla, como el comprador en el celular. */
  const typeStreet = async (value: string) => {
    const ctrl = cmp.address_form.get('address_line1')!;
    for (let i = 1; i <= value.length; i++) {
      ctrl.setValue(value.slice(0, i));
      await settle();
      await wait(20);
    }
  };

  it('el formulario queda válido a mitad de la calle y, al terminar de escribir, cotiza la tarifa fija', async () => {
    expect(cmp.homeRequiresLocation()).toBeFalse();
    await typeStreet(RIOHACHA.address_line1);
    await afterDebounce();

    expect(estimates).toHaveBeenCalledTimes(1);
    expect(cmp.shippableOptions().length).toBe(1);
    expect(cmp.shippingCost()).toBe(5000);
    expect(cmp.shippingBlockedReason()).toBeNull();
    expect(cmp.primaryAction().disabled).toBeFalse();
  });

  it('editar la calle después de cotizar vuelve a cotizar, sin quedarse en «Calculando…»', async () => {
    await typeStreet(RIOHACHA.address_line1);
    await afterDebounce();
    expect(cmp.shippingBlockedReason()).toBeNull();

    await typeStreet('Carrera 7 # 3-40');
    await afterDebounce();

    expect(estimates).toHaveBeenCalledTimes(2);
    expect(cmp.shippingBlockedReason()).toBeNull();
  });

  it('una respuesta descartada por una dirección más nueva no deja la carga encendida', async () => {
    await typeStreet(RIOHACHA.address_line1);
    const key = (cmp as never as { currentAddressKey(): string }).currentAddressKey();
    cmp.address_form.get('address_line1')!.setValue('Carrera 7 # 3-40');
    await settle();

    await cmp.fetchShipping({ ...RIOHACHA }, false, true, key);

    expect(cmp.loading_shipping()).toBeFalse();
  });

  it('si la cotización falla, dice qué pasó y «Continuar» reintenta', async () => {
    estimates.and.returnValue(throwError(() => new Error('502')));
    await typeStreet(RIOHACHA.address_line1);
    await afterDebounce();

    expect(cmp.shippingBlockedReason()).toBe(
      'No pudimos calcular el envío. Toca Continuar para reintentar.',
    );
    expect(cmp.primaryAction().disabled).toBeFalse();

    estimates.and.returnValue(of(QUOTE));
    spyOn(cmp, 'collectGuestData').and.returnValue(true);
    await cmp.nextStep();
    await settle();

    expect(estimates).toHaveBeenCalledTimes(2);
    expect(cmp.shippingBlockedReason()).toBeNull();
  });

  it('si falla una cotización vieja mientras la nueva sigue en vuelo, se sella la nueva sin aviso de error', async () => {
    const quoteA = new Subject<unknown>();
    const quoteB = new Subject<unknown>();
    estimates.and.returnValues(quoteA, quoteB);

    await typeStreet(RIOHACHA.address_line1);
    await afterDebounce(); // A en vuelo
    expect(estimates).toHaveBeenCalledTimes(1);

    await typeStreet('Carrera 7 # 3-40');
    await afterDebounce(); // B en vuelo
    expect(estimates).toHaveBeenCalledTimes(2);

    quoteA.error(new Error('502'));
    await settle();
    expect(cmp.shipping_quote_failed()).toBeFalse();
    // A ya no es la última petición: no apaga la carga de B.
    expect(cmp.loading_shipping()).toBeTrue();

    quoteB.next(QUOTE);
    quoteB.complete();
    await wait(0);
    await settle();

    expect(cmp.loading_shipping()).toBeFalse();
    expect(cmp.shipping_quote_failed()).toBeFalse();
    expect(cmp.shippingBlockedReason()).toBeNull();
    expect(cmp.shippingCost()).toBe(5000);
    expect(cmp.primaryAction().disabled).toBeFalse();
  });

  it('tras un fallo, al editar la dirección el aviso de error se limpia sin esperar el debounce', async () => {
    estimates.and.returnValue(throwError(() => new Error('502')));
    await typeStreet(RIOHACHA.address_line1);
    await afterDebounce();
    expect(cmp.shipping_quote_failed()).toBeTrue();

    estimates.and.returnValue(of(QUOTE));
    cmp.address_form.get('address_line1')!.setValue('Carrera 7 # 3-40');
    await settle();
    expect(cmp.shipping_quote_failed()).toBeFalse();
    expect(cmp.shippingBlockedReason()).not.toBe(
      'No pudimos calcular el envío. Toca Continuar para reintentar.',
    );

    await afterDebounce();
    expect(cmp.shippingBlockedReason()).toBeNull();
  });
});
