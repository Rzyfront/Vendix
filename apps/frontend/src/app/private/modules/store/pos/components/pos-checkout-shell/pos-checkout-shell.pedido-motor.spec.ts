import {
  Component,
  NO_ERRORS_SCHEMA,
  Pipe,
  PipeTransform,
  input,
  output,
  signal,
} from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule, ReactiveFormsModule } from '@angular/forms';
import { provideRouter } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';

import { PosCheckoutShellComponent } from './pos-checkout-shell.component';
import { PosEntregaStepComponent } from './steps/pos-entrega-step.component';
import { PosShippingStepComponent } from './steps/pos-shipping-step.component';
import { PosShippingQuoteNoticeComponent } from './steps/pos-shipping-quote-notice.component';
import { PosCartService } from '../../services/pos-cart.service';
import { PosPaymentService } from '../../services/pos-payment.service';
import { PosRestaurantIntegrationService } from '../../services/pos-restaurant-integration.service';
import { PosSellerCodeService } from '../../services/pos-seller-code.service';
import { PosScheduledOrderService } from '../../services/pos-scheduled-order.service';
import { PosShippingService } from '../../services/pos-shipping.service';
import { PosWithholdingCertificateService } from '../../services/pos-withholding-certificate.service';
import type { PosShippingMethod, PosShippingOption } from '../../models/shipping.model';
import { StoreOrdersService } from '../../../orders/services/store-orders.service';
import { CustomersService } from '../../../customers/services/customers.service';
import { KitchenTicketPrintService } from '../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { LodgingReservationsService } from '../../../hospitality/reservations/services/lodging-reservations.service';
import { GeocodingService } from '../../../../ecommerce/services/geocoding.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { AddressFormFieldsComponent } from '../../../../../../shared/components/address-form-fields/address-form-fields.component';
import { DianMunicipalityLookupService } from '../../../../../../shared/services/dian-municipality-lookup.service';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { CountryService } from '../../../../../../core/services/country.service';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { SaleTicketAutoPrintService } from '../../services/sale-ticket-auto-print.service';

/**
 * P1-1 (review r1) — la costura que los dobles no ven: el paso «Pedido» REAL
 * emite el método y pide avanzar en el mismo clic, y el motor de envío REAL
 * recibe ese método en la siguiente detección de cambios (o se monta en ese
 * momento si el carril era «Para llevar»). Invariante: el clic de un método se
 * juzga contra ESE método ya en el motor, nunca contra el anterior.
 */

@Pipe({ name: 'currency', standalone: true })
class CurrencyStubPipe implements PipeTransform {
  transform(value: unknown): string {
    return String(value ?? '');
  }
}

@Component({ selector: 'app-modal', standalone: true, template: `<ng-content></ng-content>` })
class ModalStub {
  readonly isOpen = input(false);
  readonly size = input('xl');
  readonly title = input('');
  readonly subtitle = input('');
  readonly dialog = input(false);
  readonly fullScreenOnMobile = input(false);
  readonly closed = output<void>();
}

@Component({ selector: 'app-icon', standalone: true, template: `` })
class IconStub {
  readonly name = input('');
  readonly size = input(16);
  readonly color = input<string | null>(null);
}

@Component({ selector: 'app-pos-payment-step', standalone: true, template: `` })
class PaymentStub {
  readonly cartState = input<unknown>(null);
  readonly checkoutIntent = input('pickup');
  readonly isRestaurantWithPrepared = input(false);
  readonly tableId = input<number | null>(null);
  readonly fulfillment = input('entrega');
  readonly sessionId = input<number | null>(null);
  readonly sellerOrderId = input<number | null>(null);
  readonly askSellerWithoutOwner = input(false);
  readonly isAnonymous = input(false);
  readonly isAlias = input(false);
  readonly customerAlias = input('');
  readonly paymentMethods = input<unknown[] | null>(null);
  readonly isProcessing = input(false);
  readonly editingOrderId = input<number | null>(null);
  readonly autoExecute = input(true);
  readonly amountOverride = input<number | null>(null);
  readonly paymentResetKey = input(0);
  readonly takeawayOrder = input(false);
  readonly deliveryType = input<string | null>(null);
  readonly reservationContext = input<{ hasBooking: boolean } | null>(null);
  readonly paymentCompleted = output<unknown>();
  readonly ctaChange = output<unknown>();
  readonly paymentReady = output<unknown>();
  readonly amountConfirmed = output<void>();
  readonly requestCustomer = output<void>();
  focusSellerCode(): boolean {
    return false;
  }
}

@Component({ selector: 'app-pos-customer-selector', standalone: true, template: `` })
class CustomerSelectorStub {
  readonly selectedCustomer = input<unknown>(null);
  readonly initialView = input<'overview' | 'search'>('overview');
  readonly allowAnonymous = input(true);
  readonly minimalInvoiceMode = input(false);
  readonly requiresElectronicInvoicing = input(false);
  readonly showTopSuggestions = input(false);
  readonly searchLimit = input(3);
  readonly splitByEstablishment = input(false);
  readonly enterPicksHighlighted = input(false);
  readonly deliveryAddress = input(false);
  readonly deliveryLockedLocation = input<unknown>(null);
  readonly deliveryRequiresLocation = input(true);
  readonly customerSelected = output<unknown>();
  readonly customerCleared = output<void>();
  readonly searchDismissed = output<void>();
  resolveIfNeeded() {
    return of(false);
  }
  hasFormIdentifiers(): boolean {
    return false;
  }
}

describe('PosCheckoutShellComponent — «Pedido» y motor de envío reales (P1-1)', () => {
  let fixture: ComponentFixture<PosCheckoutShellComponent>;
  let component: PosCheckoutShellComponent;
  let quotes: Subject<PosShippingOption[]>[];
  let pickupQuotes: Subject<PosShippingOption[]>[];
  let methodsResponse: () => ReturnType<PosShippingService['getShippingMethods']>;
  /** Hotfix pos-direccion-cliente (P2): permisos del usuario del POS. */
  let userPermissions: ReturnType<typeof signal<string[]>>;

  const pickup: PosShippingMethod = { id: 4, name: 'Recoger en tienda', type: 'pickup', is_active: true };
  const ownFleet: PosShippingMethod = {
    id: 3, name: 'Domicilio propio', type: 'own_fleet', is_active: true, distance_pricing_enabled: false,
  };
  const savedAddress = {
    id: 31, address_line1: 'Calle 1 # 2-3', city: 'Riohacha', state_province: 'La Guajira',
    country_code: 'CO', phone_number: '3001234567', is_primary: true,
  };

  const cart = (customer: Record<string, unknown> | null) => ({
    items: [{ product: { id: '7', name: 'Producto' }, itemType: 'product', quantity: 1,
      unitPrice: 1000, finalPrice: 1000, totalPrice: 1000, taxAmount: 0 }],
    customer, notes: '', internalNotes: '', appliedDiscounts: [], pendingBookings: [],
    summary: { total: 1000 }, createdAt: new Date('2026-12-10T12:00:00.000Z'),
    updatedAt: new Date('2026-12-10T12:00:00.000Z'), linkedOrderId: null, linkedOrderNumber: null,
  });
  const quote = (methodId: number, cost: number): PosShippingOption => ({
    id: 90, rate_id: 90, method_id: methodId, method_name: 'Método', method_type: 'own_fleet',
    cost, currency: 'COP',
  } as PosShippingOption);

  /** El motor real que monta el shell (`viewChild` protegido). */
  const engine = (): PosShippingStepComponent | undefined =>
    (component as unknown as { shippingStep: () => PosShippingStepComponent | undefined }).shippingStep();

  const row = (key: string): HTMLButtonElement =>
    fixture.nativeElement.querySelector(`app-pos-entrega-step [data-option="${key}"]`) as HTMLButtonElement;

  const openOnPedido = (customer: Record<string, unknown> | null): void => {
    fixture.componentRef.setInput('cartState', cart(customer));
    fixture.detectChanges();
    component.editSection(0);
    fixture.detectChanges();
    expect(component.currentStepKey()).toBe('entrega');
  };

  beforeEach(async () => {
    quotes = [];
    pickupQuotes = [];
    methodsResponse = () => of([pickup, ownFleet]);
    userPermissions = signal<string[]>(['store:pos:shipping_price_override']);
    const shippingService = {
      getShippingMethods: () => methodsResponse(),
      getAddressScope: () => of(null),
      calculateShipping: jasmine.createSpy('calculateShipping').and.callFake(() => {
        const response = new Subject<PosShippingOption[]>();
        quotes.push(response);
        return response.asObservable();
      }),
      quotePickupShipping: jasmine.createSpy('quotePickupShipping').and.callFake(() => {
        const response = new Subject<PosShippingOption[]>();
        pickupQuotes.push(response);
        return response.asObservable();
      }),
      quoteManualShipping: () => of(null),
    };

    TestBed.configureTestingModule({
      imports: [PosCheckoutShellComponent],
      providers: [
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge: () => Promise.resolve(), recoverLostCharge: () => <T>(charge$: T) => charge$ } },
        provideRouter([]),
        { provide: PosShippingService, useValue: shippingService },
        {
          provide: AuthFacade,
          useValue: { activeFiscalAreas: signal([]), isHospitality: signal(false), isRestaurant: signal(false), userPermissions, userRoles: signal([]) },
        },
        { provide: StoreSettingsFacade, useValue: { pos: () => null, checkout: () => null, settings: () => null } },
        { provide: PosCartService, useValue: { couponChecking: () => false, couponBlocksCharge: () => false } },
        { provide: PosPaymentService, useValue: {} },
        // QUI-1284 — el real inyecta HttpClient; aquí la función está apagada.
        { provide: PosSellerCodeService, useValue: { ready: () => true, payload: () => ({}), clear: () => {} } },
        {
          provide: PosRestaurantIntegrationService,
          useValue: { isRestaurantMode: () => false, currentTableSession: () => null, hasOpenTableSession: () => false },
        },
        { provide: StoreOrdersService, useValue: { getOrderById: (id: string) => of({ id: Number(id) }) } },
        { provide: ToastService, useValue: { show: () => {}, warning: () => {}, info: () => {}, error: () => {}, success: () => {} } },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => {}, format: (n: number) => '$' + n, currencySymbol: signal('$'), currencyDecimals: signal(0) },
        },
        { provide: KitchenTicketPrintService, useValue: { printAfterFire: () => {} } },
        { provide: LodgingReservationsService, useValue: {} },
        {
          provide: PosScheduledOrderService,
          useValue: {
            enabled: signal(false), schedule: signal(null), active: signal(false), hasSlot: signal(false),
            showValidation: signal(false), selectedDay: signal(null), selectedStart: signal(null),
            clear: () => {}, reset: () => {}, activate: () => {},
          },
        },
        {
          provide: PosWithholdingCertificateService,
          useValue: { pendingFile: signal(null), finishSale: () => {}, clearPending: () => {} },
        },
        { provide: MenuFilterService, useValue: { industryAllowsModule: () => true } },
        { provide: CustomersService, useValue: {} },
        { provide: CountryService, useValue: { getCountries: () => of([{ code: 'CO', name: 'Colombia' }]), getDefaultCountry: () => ({ code: 'CO' }) } },
        {
          provide: DianMunicipalityLookupService,
          useValue: {
            listDepartments: () => of([]), listByDepartment: () => of([]),
            resolveByCode: () => of(null), resolveByName: () => of(null), setBaseUrl: () => {},
          },
        },
        {
          provide: GeocodingService,
          useValue: { forward: () => of(null), reverse: () => of(null), municipalityCenter: () => of(null) },
        },
      ],
    });
    TestBed.overrideComponent(PosCheckoutShellComponent, {
      set: {
        imports: [
          ModalStub,
          IconStub,
          PosEntregaStepComponent,
          PaymentStub,
          PosShippingStepComponent,
          PosShippingQuoteNoticeComponent,
          CustomerSelectorStub,
          NgTemplateOutlet,
          CurrencyStubPipe,
        ],
        schemas: [NO_ERRORS_SCHEMA],
      },
    });
    TestBed.overrideComponent(PosEntregaStepComponent, {
      set: { imports: [IconStub], schemas: [NO_ERRORS_SCHEMA] },
    });
    TestBed.overrideComponent(PosShippingStepComponent, {
      set: {
        imports: [FormsModule, ReactiveFormsModule, AddressFormFieldsComponent, CurrencyStubPipe],
        schemas: [NO_ERRORS_SCHEMA],
      },
    });
    TestBed.overrideComponent(PosShippingQuoteNoticeComponent, {
      set: { imports: [FormsModule], schemas: [NO_ERRORS_SCHEMA] },
    });
    TestBed.overrideComponent(AddressFormFieldsComponent, { set: { template: '', imports: [] } });
    await TestBed.compileComponents();

    fixture = TestBed.createComponent(PosCheckoutShellComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('mode', 'create-payment');
  });

  it('cliente con dirección ya en el carrito: un clic en el método cotiza y completa «Pedido» (va a Cobro)', () => {
    openOnPedido({ id: 99, first_name: 'Ana', phone: '3001234567', addresses: [savedAddress] });

    row('m:3').click();
    fixture.detectChanges();
    // El motor ya tiene el método pulsado y su cotización va en camino: espera.
    expect(engine()?.selectedShippingMethod()?.id).toBe(ownFleet.id);
    expect(component.currentStepKey()).toBe('entrega');
    expect(quotes.length).toBeGreaterThan(0);

    quotes[quotes.length - 1].next([quote(ownFleet.id, 8000)]);
    fixture.detectChanges();
    expect(component.currentStepKey()).toBe('cobro');
    expect(component.shippingCost()).toBe(8000);
  });

  it('de «Recoger en tienda» completo a un domicilio sin dirección: no salta a Cobro con la recogida vieja', () => {
    openOnPedido({ id: 99, first_name: 'Ana', phone: '3001234567', addresses: [] });

    row('m:4').click();
    fixture.detectChanges();
    pickupQuotes[pickupQuotes.length - 1].next([quote(pickup.id, 0)]);
    fixture.detectChanges();
    expect(component.currentStepKey()).toBe('cobro');

    component.editSection(0);
    fixture.detectChanges();
    expect(component.currentStepKey()).toBe('entrega');

    row('m:3').click();
    expect(component.currentStepKey()).toBe('entrega');
    fixture.detectChanges();
    expect(engine()?.selectedShippingMethod()?.id).toBe(ownFleet.id);
    // Falta la dirección: se queda en «Pedido» (nunca Cobro con «Por definir»).
    expect(component.currentStepKey()).toBe('entrega');
  });

  it('P1-3 · fallo del servidor al cotizar: «Reintentar» en Cobro vuelve a cotizar y libera el cobro', () => {
    openOnPedido({ id: 99, first_name: 'Ana', phone: '3001234567', addresses: [savedAddress] });
    row('m:3').click();
    fixture.detectChanges();
    quotes[quotes.length - 1].error({ status: 500 });
    fixture.detectChanges();
    expect(component.currentStepKey()).toBe('cobro');
    expect(component.shippingBlocksCharge()).toBeTrue();

    const retry = [...fixture.nativeElement.querySelectorAll('app-pos-shipping-quote-notice button')].find(
      (b: HTMLButtonElement) => b.textContent?.trim() === 'Reintentar',
    ) as HTMLButtonElement | undefined;
    expect(retry).toBeDefined();
    const before = quotes.length;
    retry!.click();
    fixture.detectChanges();
    expect(quotes.length).toBe(before + 1);
    quotes[quotes.length - 1].next([quote(ownFleet.id, 6000)]);
    fixture.detectChanges();
    expect(component.shippingBlocksCharge()).toBeFalse();
    expect(component.shippingCost()).toBe(6000);
  });

  // P3 r2 — invariante: «Reintentar» solo cuando reintentar puede cambiar algo.
  it('P3 · un 4xx de negocio al cotizar no ofrece «Reintentar» (sí precio a mano)', () => {
    openOnPedido({ id: 99, first_name: 'Ana', phone: '3001234567', addresses: [savedAddress] });
    row('m:3').click();
    fixture.detectChanges();
    quotes[quotes.length - 1].error({ status: 422 });
    fixture.detectChanges();
    expect(engine()?.quoteFailure()).toBe('no_rate');
    const labels = [...fixture.nativeElement.querySelectorAll('app-pos-shipping-quote-notice button')]
      .map((b: HTMLButtonElement) => b.textContent?.trim());
    expect(labels).not.toContain('Reintentar');
    expect(labels).toContain('Poner precio a mano');
  });

  it('P2-2 · «Poner precio a mano» no deja cobrar hasta escribir un valor (0 incluido)', () => {
    openOnPedido({ id: 99, first_name: 'Ana', phone: '3001234567', addresses: [savedAddress] });
    row('m:3').click();
    fixture.detectChanges();
    quotes[quotes.length - 1].next([]);
    fixture.detectChanges();
    expect(component.currentStepKey()).toBe('cobro');

    component.onNoticeManualPrice();
    fixture.detectChanges();
    expect(component.shippingBlocksCharge()).toBeTrue();
    expect(fixture.nativeElement.textContent).toContain('Escribe el valor del envío');

    component.onNoticeManualAmount(0);
    fixture.detectChanges();
    expect(component.shippingBlocksCharge()).toBeFalse();
  });

  it('P1-4 · mientras cargan los métodos no ofrece «Configurar envíos»; si falla, ofrece reintentar', () => {
    const pending = new Subject<PosShippingMethod[]>();
    let fail = true;
    methodsResponse = () => (fail ? throwError(() => new Error('500')) : pending.asObservable());
    fixture.componentRef.setInput('cartState', cart(null));
    fixture.detectChanges();
    component.editSection(0);
    fixture.detectChanges();
    const text = (): string => (fixture.nativeElement.querySelector('app-pos-entrega-step') as HTMLElement).textContent ?? '';

    expect(component.pedidoMethodsStatus()).toBe('error');
    expect(text()).toContain('No se pudieron cargar los métodos de envío');
    expect(text()).not.toContain('Configurar envíos');

    fail = false;
    const retry = [...fixture.nativeElement.querySelectorAll('app-pos-entrega-step button')].find(
      (b: HTMLButtonElement) => b.textContent?.trim() === 'Reintentar',
    ) as HTMLButtonElement;
    retry.click();
    fixture.detectChanges();
    expect(text()).toContain('Cargando métodos de envío');
    expect(text()).not.toContain('Configurar envíos');

    pending.next([pickup, ownFleet]);
    fixture.detectChanges();
    expect(row('m:3')).toBeTruthy();
    expect(text()).not.toContain('Cargando métodos de envío');
  });

  // P1-A r2 — invariante: si la carga propia del motor falla y la de «Pedido»
  // no, el método pulsado en «Pedido» igual llega al motor y la venta avanza.
  it('P1-A · falla la carga del motor pero no la de «Pedido»: el método pulsado llega y avanza', () => {
    let calls = 0;
    methodsResponse = () => {
      calls += 1;
      // 1.ª petición: la del shell (lista de «Pedido»); las demás: el motor.
      return calls === 1 ? of([pickup, ownFleet]) : throwError(() => new Error('500'));
    };
    openOnPedido({ id: 99, first_name: 'Ana', phone: '3001234567', addresses: [savedAddress] });
    expect(component.pedidoMethodsStatus()).toBe('ready');

    row('m:3').click();
    fixture.detectChanges();
    fixture.detectChanges();
    expect(calls).toBeGreaterThan(1);
    expect(engine()?.methodsLoadFailed()).toBeFalse();
    expect(engine()?.selectedShippingMethod()?.id).toBe(ownFleet.id);

    quotes[quotes.length - 1].next([quote(ownFleet.id, 8000)]);
    fixture.detectChanges();
    expect(component.currentStepKey()).toBe('cobro');
    expect(component.shippingCost()).toBe(8000);
  });

  it('P1-A · fallan ambas cargas: «Reintentar» recupera «Pedido» y también el motor', () => {
    let fail = true;
    methodsResponse = () => (fail ? throwError(() => new Error('500')) : of([pickup, ownFleet]));
    openOnPedido({ id: 99, first_name: 'Ana', phone: '3001234567', addresses: [savedAddress] });
    expect(component.pedidoMethodsStatus()).toBe('error');

    fail = false;
    component.loadPedidoMethods();
    fixture.detectChanges();
    expect(component.pedidoMethodsStatus()).toBe('ready');

    row('m:3').click();
    fixture.detectChanges();
    fixture.detectChanges();
    expect(engine()?.selectedShippingMethod()?.id).toBe(ownFleet.id);
    quotes[quotes.length - 1].next([quote(ownFleet.id, 8000)]);
    fixture.detectChanges();
    expect(component.currentStepKey()).toBe('cobro');
  });

  describe('Rafael 15:46 · cuadro de carga al abrir el cobro', () => {
    const main = (): HTMLElement => fixture.nativeElement.querySelector('.checkout-main') as HTMLElement;
    const loader = (): HTMLElement | null => fixture.nativeElement.querySelector('[data-testid="checkout-main-loader"]');
    const spinner = (): HTMLElement | null => fixture.nativeElement.querySelector('[data-testid="checkout-main-spinner"]');
    const entregaVisible = (): boolean => {
      const step = fixture.nativeElement.querySelector('app-pos-entrega-step') as HTMLElement | null;
      return !!step && step.getClientRects().length > 0;
    };

    beforeEach(() => jasmine.clock().install());
    afterEach(() => jasmine.clock().uninstall());

    it('red lenta: cuadro de carga sin spinner, spinner a los 150 ms y entrada suave al llegar los datos', () => {
      const pending = new Subject<PosShippingMethod[]>();
      methodsResponse = () => pending.asObservable();
      fixture.componentRef.setInput('cartState', cart(null));
      fixture.detectChanges();

      // Reserva el alto desde el primer instante, sin mostrar las opciones.
      expect(loader()).withContext('cuadro de carga').toBeTruthy();
      expect(main().classList).toContain('checkout-main--loading');
      expect(main().getAttribute('aria-busy')).toBe('true');
      expect(entregaVisible()).withContext('opciones ocultas').toBeFalse();
      expect(spinner()).withContext('sin spinner antes de 150 ms').toBeNull();

      jasmine.clock().tick(149);
      fixture.detectChanges();
      expect(spinner()).toBeNull();
      jasmine.clock().tick(1);
      fixture.detectChanges();
      expect(spinner()).withContext('spinner de Vendix').toBeTruthy();
      expect(spinner()!.querySelector('app-spinner')).toBeTruthy();

      pending.next([pickup, ownFleet]);
      fixture.detectChanges();
      expect(loader()).toBeNull();
      expect(entregaVisible()).toBeTrue();
      expect(main().classList).toContain('checkout-main--reveal');
      expect(row('m:3')).toBeTruthy();

      jasmine.clock().tick(220);
      fixture.detectChanges();
      expect(component.mainGate()).toBe('ready');
      expect(main().classList).not.toContain('checkout-main--reveal');
    });

    it('datos que llegan en menos de 150 ms: nunca se ve el spinner', () => {
      const pending = new Subject<PosShippingMethod[]>();
      methodsResponse = () => pending.asObservable();
      fixture.componentRef.setInput('cartState', cart(null));
      fixture.detectChanges();
      jasmine.clock().tick(100);
      pending.next([pickup, ownFleet]);
      fixture.detectChanges();
      jasmine.clock().tick(200);
      fixture.detectChanges();
      expect(spinner()).toBeNull();
      expect(loader()).toBeNull();
      expect(entregaVisible()).toBeTrue();
    });

    it('datos ya cargados (caché): sin cuadro de carga ni animación', () => {
      fixture.componentRef.setInput('cartState', cart(null));
      fixture.detectChanges();
      expect(loader()).toBeNull();
      expect(component.mainGate()).toBe('ready');
      expect(main().classList).not.toContain('checkout-main--reveal');
      expect(entregaVisible()).toBeTrue();
    });

    it('cerrar y reabrir con los métodos ya cargados: no vuelve el cuadro de carga', () => {
      const pending = new Subject<PosShippingMethod[]>();
      methodsResponse = () => pending.asObservable();
      fixture.componentRef.setInput('cartState', cart(null));
      fixture.detectChanges();
      pending.next([pickup, ownFleet]);
      fixture.detectChanges();

      fixture.componentRef.setInput('isOpen', false);
      fixture.detectChanges();
      fixture.componentRef.setInput('isOpen', true);
      fixture.detectChanges();
      expect(loader()).toBeNull();
      expect(component.mainGate()).toBe('ready');
    });

    it('fallo de carga: se ve el aviso con «Reintentar», no el cuadro de carga', () => {
      const pending = new Subject<PosShippingMethod[]>();
      methodsResponse = () => pending.asObservable();
      fixture.componentRef.setInput('cartState', cart(null));
      fixture.detectChanges();
      jasmine.clock().tick(200);
      fixture.detectChanges();
      expect(spinner()).toBeTruthy();

      pending.error(new Error('500'));
      fixture.detectChanges();
      expect(loader()).toBeNull();
      const text = (fixture.nativeElement.querySelector('app-pos-entrega-step') as HTMLElement).textContent ?? '';
      expect(text).toContain('No se pudieron cargar los métodos de envío');
      expect(text).toContain('Reintentar');
    });

    it('un «Reintentar» posterior no vuelve a tapar el cobro (usa su aviso en línea)', () => {
      let fail = true;
      const pending = new Subject<PosShippingMethod[]>();
      methodsResponse = () => (fail ? throwError(() => new Error('500')) : pending.asObservable());
      fixture.componentRef.setInput('cartState', cart(null));
      fixture.detectChanges();
      fail = false;
      component.loadPedidoMethods();
      fixture.detectChanges();
      jasmine.clock().tick(500);
      fixture.detectChanges();
      expect(loader()).toBeNull();
      expect((fixture.nativeElement.querySelector('app-pos-entrega-step') as HTMLElement).textContent)
        .toContain('Cargando métodos de envío');
    });

    it('si los datos nunca llegan, el cuadro se retira al tope y quedan los estados propios del paso', () => {
      methodsResponse = () => new Subject<PosShippingMethod[]>().asObservable();
      fixture.componentRef.setInput('cartState', cart(null));
      fixture.detectChanges();
      jasmine.clock().tick(10_000);
      fixture.detectChanges();
      expect(loader()).toBeNull();
      expect(entregaVisible()).toBeTrue();
    });
  });

  // ── Hotfix pos-direccion-cliente ─────────────────────────────────────────
  // Como cajero en el POS, quiero que al cambiar el cliente de un domicilio el
  // panel me pida la dirección del nuevo, para no cobrar con la del anterior.
  describe('hotfix pos-direccion-cliente', () => {
    const ana = { id: 99, first_name: 'Ana', phone: '3001234567', addresses: [savedAddress] };
    const nueva = { id: 100, first_name: 'Mariana', phone: '3000000000', addresses: [] };
    const andres = {
      id: 101, first_name: 'Andrés', phone: '3009998888',
      // Otra ciudad (otra zona): con tarifa fija la misma zona no recotiza
      // (hotfix pos-cliente), así que «su cotización» exige otro destino.
      addresses: [{ ...savedAddress, id: 877, address_line1: 'Calle 14F con Carrera 31', city: 'Maicao' }],
    };

    /** A con dirección + domicilio: un clic, cotiza y queda en Cobro. */
    const deliveryInCobro = (): void => {
      openOnPedido(ana);
      row('m:3').click();
      fixture.detectChanges();
      quotes[quotes.length - 1].next([quote(ownFleet.id, 6000)]);
      fixture.detectChanges();
      expect(component.currentStepKey()).toBe('cobro');
      expect(component.shippingCost()).toBe(6000);
    };
    const pickInCliente = (customer: Record<string, unknown>): void => {
      component.editSection(component.stepKeys().indexOf('cliente'));
      fixture.detectChanges();
      component.onSelectCustomerAndAdvance(customer as never);
      // El carrito todavía tiene al cliente anterior (llega asíncrono).
      fixture.detectChanges();
    };

    it('B3 · Cobro con A → «Editar» Cliente → cliente nuevo sin dirección: vuelve a Pedido con «Por definir»', () => {
      deliveryInCobro();
      pickInCliente(nueva);
      expect(component.currentStepKey()).toBe('entrega');

      fixture.componentRef.setInput('cartState', cart(nueva));
      fixture.detectChanges();
      expect(component.currentStepKey()).toBe('entrega');
      expect(engine()?.address()).toBeNull();
      expect(component.shippingCost()).toBe(0);
      expect(component.shippingStatusText()).toBe('Por definir');
      expect(component.showPedidoDeliveryDetails()).toBeTrue();
    });

    it('C1 · cliente nuevo con dirección: avanza a Cobro con SU cotización (un clic sin regresión)', () => {
      deliveryInCobro();
      pickInCliente(andres);
      expect(component.currentStepKey()).toBe('entrega');

      fixture.componentRef.setInput('cartState', cart(andres));
      fixture.detectChanges();
      expect(engine()?.addressId()).toBe(877);
      expect(component.currentStepKey()).toBe('entrega');
      quotes[quotes.length - 1].next([quote(ownFleet.id, 10000)]);
      fixture.detectChanges();
      expect(component.currentStepKey()).toBe('cobro');
      expect(component.shippingCost()).toBe(10000);
    });

    /**
     * Hotfix pos-cliente (Rafael, 2026-12-20) — Como cajero, en un domicilio
     * sin cliente elijo el método, creo el cliente nuevo y vuelvo a «Pedido»
     * con el método intacto y el cursor en la dirección (no en la lista de
     * métodos); si el cliente nuevo ya trae su dirección, sigo a Cobro.
     */
    const settle = async (): Promise<void> => {
      fixture.detectChanges();
      await fixture.whenStable();
      await Promise.resolve();
    };

    it('hotfix pos-cliente · cliente nuevo sin dirección: el domicilio sigue y el foco queda en la dirección', async () => {
      openOnPedido(null);
      row('m:3').click();
      fixture.detectChanges();
      expect(component.currentStepKey()).toBe('cliente');

      component.onSelectCustomerAndAdvance(nueva as never);
      fixture.detectChanges();
      expect(component.currentStepKey()).toBe('entrega');
      fixture.componentRef.setInput('cartState', cart(nueva));
      fixture.detectChanges();

      // El método del domicilio no se perdió y el formulario de dirección está a la vista.
      expect(engine()?.selectedShippingMethod()?.id).toBe(ownFleet.id);
      expect(component.showPedidoDeliveryDetails()).toBeTrue();
      const host = fixture.nativeElement.querySelector(
        '[data-testid="pedido-delivery"] app-address-form-fields',
      ) as HTMLElement | null;
      expect(host).not.toBeNull();
      // El formulario real está aislado (plantilla vacía): un campo de calle basta.
      const street = document.createElement('input');
      host!.appendChild(street);
      await settle();

      expect(component.currentStepKey()).toBe('entrega');
      expect(document.activeElement).toBe(street);
    });

    it('hotfix pos-cliente · cliente nuevo creado con su dirección: sigue solo a Cobro con la tarifa', async () => {
      openOnPedido(null);
      row('m:3').click();
      fixture.detectChanges();
      component.onSelectCustomerAndAdvance(andres as never);
      fixture.detectChanges();
      fixture.componentRef.setInput('cartState', cart({ ...andres, preferred_address_id: 877 }));
      fixture.detectChanges();
      expect(engine()?.addressId()).toBe(877);
      quotes[quotes.length - 1].next([quote(ownFleet.id, 10000)]);
      await settle();

      expect(component.currentStepKey()).toBe('cobro');
      expect(component.shippingCost()).toBe(10000);
    });

    it('H4 · el carrito cambia a un cliente sin dirección estando en Cobro: vuelve a Pedido con el formulario', () => {
      deliveryInCobro();
      fixture.componentRef.setInput('cartState', cart(nueva));
      fixture.detectChanges();
      fixture.detectChanges();
      expect(component.currentStepKey()).toBe('entrega');
      expect(component.showPedidoDeliveryDetails()).toBeTrue();
      expect(component.shippingStatusText()).toBe('Por definir');
    });

    it('D1 · quitar el cliente: el envío queda «Por definir», sin la tarifa anterior', () => {
      deliveryInCobro();
      fixture.componentRef.setInput('cartState', cart(null));
      fixture.detectChanges();
      expect(component.shippingCost()).toBe(0);
      expect(engine()?.shippingRateId()).toBeNull();
      expect(component.shippingStatusText()).toBe('Por definir');
    });

    it('P2 · sin el permiso, el aviso de Cobro no ofrece «Poner precio a mano»', () => {
      userPermissions.set([]);
      openOnPedido(ana);
      row('m:3').click();
      fixture.detectChanges();
      quotes[quotes.length - 1].error({ status: 422 });
      fixture.detectChanges();
      expect(component.canOverrideShippingPrice()).toBeFalse();
      const labels = [...fixture.nativeElement.querySelectorAll('app-pos-shipping-quote-notice button')]
        .map((b: HTMLButtonElement) => b.textContent?.trim());
      expect(labels).toContain('Corregir dirección');
      expect(labels).not.toContain('Poner precio a mano');
      component.onNoticeManualPrice();
      expect(engine()?.manualCostOverride()).toBeFalse();
    });

    it('P2 · el motivo escrito en el aviso de Cobro llega al motor', () => {
      openOnPedido(ana);
      row('m:3').click();
      fixture.detectChanges();
      quotes[quotes.length - 1].next([]);
      fixture.detectChanges();
      component.onNoticeManualPrice();
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('[data-testid="pos-notice-manual-reason"]')).not.toBeNull();
      component.onNoticeManualReason('Zona cercana');
      component.onNoticeManualAmount(2000);
      expect(engine()?.buildShippingContext()).toEqual(jasmine.objectContaining({
        manualShippingPrice: 2000, manualShippingReason: 'Zona cercana',
      }));
    });
  });

  it('P1-4 · tienda sin métodos activos (carga correcta): sí ofrece «Configurar envíos»', () => {
    methodsResponse = () => of([]);
    openOnPedido(null);
    const text = (fixture.nativeElement.querySelector('app-pos-entrega-step') as HTMLElement).textContent ?? '';
    expect(text).toContain('Configurar envíos');
  });
});
