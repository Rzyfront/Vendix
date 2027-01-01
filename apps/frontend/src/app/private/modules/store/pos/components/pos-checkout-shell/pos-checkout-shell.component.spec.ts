import { Component, Directive, Pipe, PipeTransform, TemplateRef, Type, WritableSignal, computed, input, model, output, runInInjectionContext, signal, viewChild } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ReactiveFormsModule } from '@angular/forms';
import { NgTemplateOutlet } from '@angular/common';
import { Subject, of } from 'rxjs';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';

import {
  CUSTOMER_QUICK_EDIT_PENDING_HINT,
  PosCheckoutShellComponent,
} from './pos-checkout-shell.component';
import { PosCartService } from '../../services/pos-cart.service';
import { PosPaymentService } from '../../services/pos-payment.service';
import { PosRestaurantIntegrationService } from '../../services/pos-restaurant-integration.service';
import { StoreOrdersService } from '../../../orders/services/store-orders.service';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { PosWithholdingCertificateService } from '../../services/pos-withholding-certificate.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { PaymentCollectorComponent } from '../../../../../../shared/components/payment-collector/payment-collector.component';
import { PaymentMethodsCatalogService } from '../../../../../../shared/services/payment-methods-catalog.service';
import { PaymentMethodType, type PaymentMethod } from '../../../../../../shared/models/payment-method.model';
import { PosPaymentStepComponent } from './steps/pos-payment-step.component';
import { PosWalletService } from '../../services/pos-wallet.service';
import { PosCashRegisterService } from '../../services/pos-cash-register.service';
import { SerialNumbersService } from '../../../serial-numbers/services/serial-numbers.service';
import { WompiService } from '../../../../../../shared/services/wompi.service';
import { deliveryTypeToEntregaChoice } from '../../models/cart.model';
import type { PosCustomer } from '../../models/customer.model';
import { shouldAutoPrintDispatchTicket } from '../../../../../../shared/services/print/dispatch-ticket-autoprint';
import { ERROR_MESSAGES } from '../../../../../../core/utils/error-messages';
import { KitchenTicketPrintService } from '../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { LodgingReservationsService } from '../../../hospitality/reservations/services/lodging-reservations.service';
import { PosSellerCodeService } from '../../services/pos-seller-code.service';
import { PosScheduledOrderService } from '../../services/pos-scheduled-order.service';
import { PosShippingService } from '../../services/pos-shipping.service';

/** pos-envio-flujo — métodos que devuelve el servicio de envío del shell. */
const shippingMethodsMock = [
  { id: 4, name: 'Recoger en tienda', type: 'pickup', is_active: true },
  { id: 3, name: 'Domicilio propio', type: 'own_fleet', is_active: true },
];
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { provideRouter } from '@angular/router';
import { AccessGateService } from '../../../../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../../../../core/services/plan-paywall.service';
import {
  FISCAL_NOTICE_COPY,
  FISCAL_NOTICE_NEUTRAL_LINE,
  FiscalModuleNoticeComponent,
} from '../../../../../../shared/components/fiscal-module-notice/fiscal-module-notice.component';
import { SaleTicketAutoPrintService } from '../../services/sale-ticket-auto-print.service';

/**
 * CP-POS-CHECKOUT-KEYBOARD — matriz teclado × paso del modal de pago.
 *
 * Los hijos se sustituyen por stubs con el mismo selector y la mínima API que
 * el shell lee (signals/métodos). Así se prueba el enrutado de teclas y la
 * invariante "las flechas nunca hacen submit" sin montar el checkout real.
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

@Component({ selector: 'app-steps-line', standalone: true, template: `` })
class StepsLineStub {
  readonly steps = input<unknown[]>([]);
  readonly currentStep = input(0);
  readonly clickable = input(false);
  readonly orientation = input('horizontal');
  readonly size = input('md');
  readonly fillHeight = input(false);
  readonly minHeightPx = input(0);
  readonly stepClicked = output<number>();
}

@Component({ selector: 'app-icon', standalone: true, template: `` })
class IconStub {
  readonly name = input('');
  readonly size = input(16);
  readonly color = input<string | null>(null);
}

@Component({
  selector: 'app-pos-entrega-step',
  standalone: true,
  template: `<ng-content select="[pedidoHeaderAction]"></ng-content><ng-content select="[pedidoHeaderPanel]"></ng-content>`,
})
class EntregaStub {
  readonly cartState = input<unknown>(null);
  readonly tableId = input<number | null>(null);
  readonly initialChoice = input<string>('llevar');
  readonly allowTable = input(true);
  readonly tableLocked = input(false);
  readonly staleSessionId = signal<number | null>(null);
  readonly unified = input(false);
  readonly shippingMethods = input<readonly unknown[]>([]);
  readonly shippingMethodId = input<number | null>(null);
  readonly methodsStatus = input<string>('ready');
  readonly methodPicked = output<number>();
  readonly configureShipping = output<void>();
  readonly retryMethods = output<void>();
  // La plantilla del shell enlaza `[(choice)]="entregaChoice"` (`:71`) y el doble
  // debe exponerlo como model() para aceptar two-way binding y evitar NG0303.
  readonly choice = model<'mesa' | 'llevar' | 'enviar'>('llevar');
  readonly picked = model<boolean>(true);
  readonly advanceRequested = output<void>();
  needsTableFlag = false;
  readonly openTablePicker = signal(false);
  readonly checkoutTableId = signal<number | null>(null);
  readonly effectiveTableId = signal<number | null>(null);
  needsTable(): boolean {
    return this.needsTableFlag;
  }
}

/** QUI-1284 — campo del código de vendedor (solo en «guardar borrador»). */
@Component({ selector: 'app-pos-seller-code-field', standalone: true, template: `` })
class SellerCodeFieldStub {
  readonly orderId = input<number | null>(null);
  readonly disabled = input(false);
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
  readonly preferredMethodId = input<string | null>(null);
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
  readonly mode = signal('contado');
  readonly subStep = signal(0);
  readonly modoOffset = signal(0);
  readonly selectedMethodName = signal<string | null>(null);
  readonly hasPendingSubSteps = signal(false);
  readonly canAdvanceSubStep = signal(true);
  readonly canSubmit = signal(true);
  readonly selectedMethodType = signal<string | null>(null);
  readonly awaitingDefaultMethod = signal(false);
  readonly multiEnabled = signal(false);
  readonly tipAmount = signal(0);
  readonly isWompiSelected = signal(false);
  /** QUI-1160 — venta de $0: el collector no pide medio de pago. */
  readonly noCharge = signal(false);
  readonly collectedIsProcessing = signal(false);
  /** QUI-576 — neto del cobro de contado (0 = cobra el bruto). */
  readonly withholdingToCollect = signal(0);
  advanceRet = false;
  advanceSubStepOrConfirm(): boolean {
    return this.advanceRet;
  }
  flashValidation(): void {}
  triggerSubmit(): void {}
  requestSubmit(): void {
    this.triggerSubmit();
  }
  focusSellerCode(): boolean {
    return false;
  }
}

@Component({ selector: 'app-pos-shipping-step', standalone: true, template: `<ng-template #clientDetails><span class="projected-delivery">Dirección junto al cliente</span></ng-template>` })
class ShippingStub {
  readonly cartState = input<unknown>(null);
  readonly customerAlias = input<string>('');
  readonly editingOrderId = input<number | null>(null);
  readonly detailsInCliente = input(false);
  readonly embedded = input(false);
  readonly initialMethodId = input<number | null>(null);
  /** Hotfix pos-direccion-cliente (P2). */
  readonly canOverridePrice = input(false);
  readonly manualShippingReason = signal('');
  readonly clientDeliveryDetails = viewChild<TemplateRef<unknown>>('clientDetails');
  // pos-envio-flujo — API que lee el paso «Pedido» unificado y el aviso de Cobro.
  readonly selectedShippingMethod = signal<{ id: number; name: string; type: string } | null>(
    { id: 3, name: 'Domicilio propio', type: 'own_fleet' },
  );
  readonly requiresAddress = signal(true);
  readonly addressSummary = signal('Cra 7 # 12-30, Bogotá');
  // Hotfix pos-cliente — lo que el shell lee para la dirección del cliente nuevo.
  readonly isPickupMethod = signal(false);
  readonly addressScope = signal<unknown>(null);
  readonly requiresMapPoint = signal(false);
  readonly storeFixedRateOnly = signal(true);
  readonly addressEditing = signal(false);
  readonly addressId = signal<number | null>(31);
  readonly quoteFailure = signal<'unlocated' | 'no_rate' | 'error' | null>(null);
  readonly isFreeConfiguredRate = signal(false);
  readonly manualCostOverride = signal(false);
  readonly shippingRateId = signal<number | null>(12);
  readonly manualShippingPrice = signal(0);
  readonly manualPriceAwaitingValue = signal(false);
  retryCalls = 0;
  retryQuote(): void {
    this.retryCalls++;
  }
  useCustomShippingRate(): void {
    this.manualCostOverride.set(true);
    this.manualPriceAwaitingValue.set(true);
    this.shippingRateId.set(null);
    this.quoteFailure.set(null);
  }
  onShippingCostChange(value: number): void {
    this.manualPriceAwaitingValue.set(false);
    this.manualShippingPrice.set(value);
    this.shippingCost.set(value);
  }
  editSavedAddress(_id: number): void {
    this.addressEditing.set(true);
  }
  readonly shippingCompleted = output<unknown>();
  readonly selectionMade = output<void>();
  readonly shippingCost = signal(0);
  readonly notes = signal('');
  readonly shipSubStep = signal(0);
  readonly shipSubSteps = signal<any[]>([]);
  readonly canConfirm = signal(true);
  /** The shipping quote relaunched by a tap is still on its way. */
  readonly isCalculatingShipping = signal(false);
  readonly locatingAddress = signal(false);
  readonly manualAddressLocating = signal(false);
  readonly quoteResolving = computed(() =>
    this.isCalculatingShipping() || this.locatingAddress() || this.manualAddressLocating());
  readonly shipIsProcessing = signal(false);
  readonly isProcessing = this.shipIsProcessing;
  readonly hasShippingChanges = signal(false);
  readonly editorValidationError = signal<string | null>(null);
  readonly preservationWarning = signal<string | null>(null);
  readonly shippingContext = signal<any>(null);
  buildShippingContext(): any { return this.shippingContext(); }
  attemptNextSubStep(): boolean {
    return true;
  }
  attemptPrevSubStep(): boolean {
    return false;
  }
  flashValidation(): void {}
  validateDetailsForCliente(): boolean { return true; }
  revealMissingDetail(): void {}
  /** Signal-backed so the shell's reactive (deferred) advance sees changes. */
  readonly detailsCompleteSig = signal(true);
  get detailsComplete(): boolean { return this.detailsCompleteSig(); }
  set detailsComplete(value: boolean) { this.detailsCompleteSig.set(value); }
  deliveryDetailsComplete(): boolean { return this.detailsCompleteSig(); }
  /** Hotfix pos-direccion-cliente (H2/H4). */
  missingDeliveryDetail(): 'shipping-method' | 'address' | null {
    return this.detailsCompleteSig() ? null : 'address';
  }
  addressBelongsToOtherCustomer(): boolean { return false; }
  execute(_submit: unknown): void {}
}

@Component({ selector: 'app-pos-shipping-quote-notice', standalone: true, template: `<span class="notice-stub">aviso</span>` })
class ShippingQuoteNoticeStub {
  readonly failure = input<string | null>(null);
  readonly methodName = input('');
  readonly manual = input(false);
  readonly manualAmount = input(0);
  readonly flash = input(false);
  readonly fixAddressAllowed = input(true);
  readonly awaitingValue = input(false);
  readonly manualAllowed = input(true);
  readonly manualReason = input('');
  readonly manualReasonChange = output<string>();
  readonly fixAddress = output<void>();
  readonly manualPrice = output<void>();
  readonly retry = output<void>();
  readonly manualAmountChange = output<number>();
}

@Component({ selector: 'app-station-deposit-legend', standalone: true, template: `` })
class StationDepositLegendStub {
  readonly legend = input<unknown>(null);
}

@Component({ selector: 'app-spinner', standalone: true, template: `` })
class SpinnerStub {
  readonly size = input('md');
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
  /** CP-pos-customer-stale (F-003) — el shell lo lee en attemptNextStep; false = flujo legacy. */
  hasFormIdentifiers(): boolean {
    return false;
  }
}

@Component({ selector: 'app-pos-customer-quick-edit', standalone: true, template: `<div data-testid="customer-quick-edit-stub"></div>` })
class CustomerQuickEditStub {
  readonly customer = input<PosCustomer | null>(null);
  readonly canEditBillingAddress = input<boolean>(true);
  readonly saving = signal(false);
  readonly saved = output<PosCustomer>();
  readonly partiallySaved = output<PosCustomer>();
  readonly cancelled = output<void>();
}

@Component({ selector: 'app-address-form-fields', standalone: true, template: `` })
class AddressStub {
  readonly initialAddress = input<unknown>(null);
  readonly requirePhone = input(false);
  readonly showErrors = input(false);
  readonly addressChange = output<unknown>();
  readonly validChange = output<boolean>();
}

/** Hijo de pedidos programados: el shell lo proyecta por secciones. */
@Component({ selector: 'app-pos-scheduled-order-picker', standalone: true, template: `` })
class ScheduledOrderPickerStub {
  readonly section = input<string>('toggle');
  readonly methodName = input<string | null>(null);
  readonly hasCustomer = input(true);
  readonly cartItems = input<readonly unknown[]>([]);
}

/** QUI-576 — aviso del certificado de retención; el shell solo le pasa monto y cliente. */
@Component({ selector: 'app-pos-withholding-certificate-notice', standalone: true, template: `` })
class WithholdingCertificateNoticeStub {
  readonly withholdingAmount = input<number>(0);
  readonly customerId = input<number | null>(null);
}

/** CP-pos-checkout-enter-focus — stubs para montar el collector real aislado. */
@Directive({ selector: '[appCurrencyInput]', standalone: true })
class CurrencyInputStub {
  readonly currencyDecimals = input<number | undefined>(undefined);
  // #1179 — los campos de efectivo recibido enlazan [selectOnFocus].
  readonly selectOnFocus = input<boolean>(false);
}

@Component({ selector: 'app-payment-wompi-fields', standalone: true, template: `` })
class WompiFieldsStub {
  readonly slice = input<unknown>(null);
  readonly sliceChange = output<unknown>();
}

@Component({ selector: 'app-payment-credit-fields', standalone: true, template: `` })
class CreditFieldsStub {
  readonly terms = input<unknown>(null);
  readonly termsChange = output<unknown>();
  readonly financeBase = input(0);
  readonly paymentMethods = input<unknown[]>([]);
  readonly currencyDecimals = input<number | undefined>(undefined);
}

/** V19 — pasa el momento breve tras un avance automático en que el pie aún no registra. */
const cashierSeesPanel = (shell: PosCheckoutShellComponent): void => {
  (shell as unknown as { registerHold: unknown }).registerHold = null;
};

describe('PosCheckoutShellComponent — matriz de teclado (CP-POS-CHECKOUT-KEYBOARD)', () => {
  let fixture: ComponentFixture<PosCheckoutShellComponent>;
  let component: PosCheckoutShellComponent;
  const couponChecking = signal(false);
  let integrationMock: {
    isRestaurantMode: () => boolean;
    currentTableSession: () => null;
    hasOpenTableSession: () => boolean;
  };
  let settingsMock: { pos: () => any; checkout: () => null };
  let posSettings: WritableSignal<any>;
  let restaurantMode: WritableSignal<boolean>;
  let authPermissions: WritableSignal<string[]>;
  let authRoles: WritableSignal<string[]>;
  /** Store industries seen by the industry helper of the menu (QUI-1001). */
  let industryAllowsScheduled: WritableSignal<boolean>;
  /** QUI-576 — certificado de retención del cliente (el real inyecta HttpClient). */
  // QUI-1284 — el real inyecta HttpClient; aquí la función está apagada.
  let sellerCodeMock: { ready: () => boolean; payload: () => object; clear: jasmine.Spy };
  let certificateMock: {
    pendingFile: WritableSignal<File | null>;
    finishSale: jasmine.Spy;
    clearPending: jasmine.Spy;
  };
  let scheduledMock: {
    enabled: WritableSignal<boolean>;
    schedule: WritableSignal<unknown>;
    active: WritableSignal<boolean>;
    hasSlot: WritableSignal<boolean>;
    showValidation: WritableSignal<boolean>;
    selectedDay: WritableSignal<{ date: string; slots: Array<{ start: string; local_start: string; local_end: string }> } | null>;
    selectedStart: WritableSignal<string | null>;
    clear: () => void;
    reset: () => void;
    resetCalls: number;
    activate: () => void;
  };

  const payStub = (): PaymentStub =>
    fixture.debugElement.query(By.directive(PaymentStub)).componentInstance as PaymentStub;

  /**
   * `viewChild(ClaseReal)` no casa con un stub (no es instanceof), así que el
   * shell vería todos los childs como undefined. Se inyectan los stubs
   * montados en los slots viewChild: el shell solo lee su API pública.
   */
  /**
   * El slot debe ser UNA señal estable por componente, no un closure nuevo en
   * cada `wireStubs()`. Un viewChild real es una señal: los `computed()` del
   * shell (p. ej. `shippingCost`) la rastrean y se recalculan cuando cambia la
   * instancia. Con un closure plano, un computed que ya corrió queda atado a
   * las señales del stub ANTERIOR y nunca ve el nuevo — el test mediría un
   * memo rancio, no el componente.
   */
  const bindSlot = (name: string, instance: unknown): void => {
    const current = (component as any)[name];
    if (current?.__stubSlot) {
      current.set(instance);
      return;
    }
    const slot = signal(instance);
    Object.defineProperty(slot, '__stubSlot', { value: true });
    Object.defineProperty(component, name, { value: slot, configurable: true });
  };

  const wireStubs = (): void => {
    bindSlot('paymentStep', payStub());
    const entregaEl = fixture.debugElement.query(By.directive(EntregaStub));
    bindSlot(
      'entregaStep',
      entregaEl
        ? entregaEl.componentInstance
        : TestBed.runInInjectionContext(() => new EntregaStub()),
    );
    // Envío solo se monta en delivery: si no está, stub suelto para el slot.
    // Se publica con `.set()` sobre la misma señal para que los computeds
    // del shell se invaliden al re-enlazar (un closure nuevo no avisa).
    const shipEl = fixture.debugElement.query(By.directive(ShippingStub));
    bindSlot(
      'shippingStep',
      shipEl
        ? shipEl.componentInstance
        : TestBed.runInInjectionContext(() => new ShippingStub()),
    );
  };

  /** Evento de teclado mínimo; target falsificado para las ramas de Enter. */
  const keyEvent = (key: string, target?: unknown) =>
    ({
      key,
      target: target ?? { tagName: 'DIV', closest: () => null, isContentEditable: false },
      preventDefault: () => {},
      defaultPrevented: false,
    }) as unknown as KeyboardEvent;

  const checkoutCart = (createdAt: Date, overrides: Record<string, unknown> = {}) => ({
    items: [{ product: { id: '7', name: 'Producto' }, quantity: 1,
      unitPrice: 1000, finalPrice: 1000, totalPrice: 1000, taxAmount: 0 }],
    customer: { id: 99, first_name: 'Cliente' }, notes: '', internalNotes: '',
    appliedDiscounts: [], pendingBookings: [], summary: { total: 1000 },
    createdAt, updatedAt: createdAt, linkedOrderId: null, linkedOrderNumber: null,
    ...overrides,
  });

  const searchTarget = {
    tagName: 'INPUT',
    isContentEditable: false,
    closest: (sel: string) => (sel.includes('app-inputsearch') ? {} : null),
  };
  const buttonTarget = {
    tagName: 'BUTTON',
    isContentEditable: false,
    closest: () => ({}),
  };
  // CP-pos-checkout-enter-focus — SELECT nativo (ej. cuenta bancaria).
  const selectTarget = {
    tagName: 'SELECT',
    isContentEditable: false,
    closest: () => null,
  };

  /** Monta el shell; el `app-modal` real solo donde se prueban sus propios listeners. */
  const mountShell = async (modal: Type<unknown> = ModalStub): Promise<void> => {
    // El mock lee una señal: los computed del shell que hacen short-circuit
    // antes de leer señales solo se invalidan por deps reactivas.
    restaurantMode = signal(false);
    integrationMock = {
      isRestaurantMode: () => restaurantMode(),
      currentTableSession: () => null,
      hasOpenTableSession: () => false,
    };
    posSettings = signal(null);
    authPermissions = signal<string[]>([]);
    authRoles = signal<string[]>([]);
    settingsMock = { pos: () => posSettings(), checkout: () => null };
    industryAllowsScheduled = signal(true);
    scheduledMock = {
      enabled: signal(false),
      schedule: signal(null),
      active: signal(false),
      hasSlot: signal(false),
      showValidation: signal(false),
      selectedDay: signal(null),
      selectedStart: signal(null),
      clear: () => {},
      reset: () => {
        scheduledMock.active.set(false);
        scheduledMock.hasSlot.set(false);
        scheduledMock.resetCalls++;
      },
      resetCalls: 0,
      activate: () => scheduledMock.active.set(true),
    };

    sellerCodeMock = { ready: () => true, payload: () => ({}), clear: jasmine.createSpy('clear') };
    certificateMock = {
      pendingFile: signal<File | null>(null),
      finishSale: jasmine.createSpy('finishSale'),
      clearPending: jasmine.createSpy('clearPending'),
    };
    TestBed.configureTestingModule({
      imports: [PosCheckoutShellComponent],
      providers: [
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge: () => Promise.resolve(), recoverLostCharge: () => <T>(charge$: T) => charge$ } },
        // pos-envio-flujo — métodos de envío de la lista de «Pedido».
        { provide: PosShippingService, useValue: { getShippingMethods: () => of(shippingMethodsMock) } },
        {
          provide: AuthFacade,
          useValue: {
            activeFiscalAreas: signal([]),
            isHospitality: signal(false),
            isRestaurant: signal(true),
            userPermissions: authPermissions,
            userRoles: authRoles,
          },
        },
        { provide: StoreSettingsFacade, useValue: settingsMock },
        { provide: PosCartService, useValue: { couponChecking, couponBlocksCharge: () => false } },
        { provide: PosPaymentService, useValue: {} },
        { provide: PosSellerCodeService, useValue: sellerCodeMock },
        { provide: PosRestaurantIntegrationService, useValue: integrationMock },
        { provide: StoreOrdersService, useValue: { getOrderById: (id: string) => of({ id: Number(id) }) } },
        { provide: ToastService, useValue: {} },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => {}, format: (n: number) => '$' + n } },
        { provide: KitchenTicketPrintService, useValue: { printAfterFire: () => {} } },
        { provide: LodgingReservationsService, useValue: {} },
        // El servicio real inyecta HttpClient y este spec no lo provee; el
        // shell solo lee el estado compartido del pedido programado.
        { provide: PosScheduledOrderService, useValue: scheduledMock },
        // QUI-576 — el real inyecta HttpClient (subida del certificado).
        { provide: PosWithholdingCertificateService, useValue: certificateMock },
        {
          provide: MenuFilterService,
          useValue: {
            industryAllowsModule: (key: string) =>
              key === 'orders_scheduled' ? industryAllowsScheduled() : true,
          },
        },
      ],
    });

    TestBed.overrideComponent(PosCheckoutShellComponent, {
      set: {
        imports: [
          modal,
          StepsLineStub,
          IconStub,
          SpinnerStub,
          StationDepositLegendStub,
          EntregaStub,
          SellerCodeFieldStub,
          PaymentStub,
          ShippingStub,
          CustomerSelectorStub,
          CustomerQuickEditStub,
          AddressStub,
          ScheduledOrderPickerStub,
          WithholdingCertificateNoticeStub,
          ShippingQuoteNoticeStub,
          NgTemplateOutlet,
          CurrencyStubPipe,
        ],
      },
    });

    await TestBed.compileComponents();
    fixture = TestBed.createComponent(PosCheckoutShellComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('mode', 'create-payment');
    fixture.detectChanges();
    wireStubs();
    fixture.detectChanges();
  };

  beforeEach(() => mountShell());

  it('offers alias for delivery while leaving anonymous delivery disabled', () => {
    posSettings.set({ allow_alias_sales: true });
    component.entregaChoice.set('enviar');
    fixture.detectChanges();
    wireStubs();
    fixture.detectChanges();

    const alias = [...fixture.nativeElement.querySelectorAll('.sale-type-btn')]
      .find((button: HTMLButtonElement) => button.textContent?.includes('Alias')) as HTMLButtonElement;
    expect(alias.textContent).toContain('Alias');
    expect(alias.disabled).toBeFalse();
    component.onSelectSaleMode('alias');
    expect(component.saleMode()).toBe('alias');
    expect(component.customerRequiredByAddress()).toBeFalse();
    expect(component.anonymousBlockedByDelivery()).toBeTrue();
  });

  it('keeps clicked delivery alias selected after effects run and shows the alias input', () => {
    posSettings.set({ allow_alias_sales: true });
    component.entregaChoice.set('enviar');
    component.currentStep.set(1); // Cliente panel must be visible, not just mounted.
    fixture.detectChanges();
    wireStubs();
    fixture.detectChanges();

    const aliasButton = [...fixture.nativeElement.querySelectorAll('.sale-type-btn')]
      .find((button: HTMLButtonElement) => button.textContent?.includes('Alias')) as HTMLButtonElement;
    expect(aliasButton.disabled).toBeFalse();
    aliasButton.click();
    fixture.detectChanges(); // Flush constructor effects that can rewrite saleMode.
    fixture.detectChanges();

    expect(component.saleMode()).toBe('alias');
    expect(component.clienteSubStep()).toBe(1);
    const aliasInput = fixture.nativeElement.querySelector('input[aria-label="Nombre o referencia de la venta"]') as HTMLInputElement | null;
    expect(aliasInput).not.toBeNull();
    expect(aliasInput?.closest('.step-panel')?.classList.contains('step-hidden')).toBeFalse();
  });

  it('still resets an anonymous sale when delivery effects run', () => {
    posSettings.set({ allow_anonymous_sales: true, allow_alias_sales: true });
    component.entregaChoice.set('enviar');
    fixture.detectChanges();
    component.saleMode.set('anonymous');
    fixture.detectChanges();

    expect(component.saleMode()).toBe('customer');
    expect(component.userOverrideAnonymous()).toBeFalse();
  });

  it('saves alias home-delivery draft with snapshot, no address POST and no customer', () => {
    component.saleMode.set('alias');
    component.customerAlias.set('Portería torre B');
    const saveDraft = jasmine.createSpy('saveDraft').and.returnValue(of({ success: true, order: { id: 42 } }));
    Object.assign(TestBed.inject(PosPaymentService), { saveDraft });
    Object.assign(TestBed.inject(ToastService), { success: jasmine.createSpy('success') });
    spyOn<any>(component, 'finishDraft').and.stub();
    const state = { items: [{ product: { id: '7' }, quantity: 1 }], customer: {
      id: 9, first_name: 'Stale',
    } } as any;
    const shipping = { deliveryType: 'home_delivery', shippingMethodId: 3, shippingAddressId: 33,
      shippingCost: 500, shippingAddress: { address_line1: 'Calle 1', city: 'Bogotá', country_code: 'CO' },
    } as any;

    (component as any).createRetailDraft(state, shipping);

    const args = saveDraft.calls.mostRecent().args;
    expect(args[0].customer).toBeNull();
    expect(args[2]).toBe('Portería torre B');
    expect(args[3].shippingAddressId).toBeUndefined();
    expect(args[3].shippingAddress.address_line1).toBe('Calle 1');
  });

  it('QUI-1284: al salir del cobro sin cobrar, el código de vendedor no pasa a la siguiente venta', () => {
    sellerCodeMock.clear.calls.reset();
    fixture.destroy();
    expect(sellerCodeMock.clear).toHaveBeenCalledTimes(1);
  });

  it('→ en paso intermedio llama a Siguiente con source arrows y no cobra', () => {
    // mode create-payment + default llevar → [Entrega, Cliente, Cobro], paso 0.
    expect(component.currentStepKey()).toBe('entrega');
    const next = spyOn(component, 'attemptNextStep');
    const confirm = spyOn(component, 'onPrimaryConfirm');
    component.onShellKeydown(keyEvent('ArrowRight'));
    expect(next).toHaveBeenCalledOnceWith({ source: 'arrows' });
    expect(confirm).not.toHaveBeenCalled();
  });

  it('→ en CTA terminal es no-op: ni avanza ni cobra', () => {
    component.currentStep.set(2); // Cobro, último
    fixture.detectChanges();
    expect(component.isLastStep()).toBeTrue();
    const next = spyOn(component, 'attemptNextStep');
    const confirm = spyOn(component, 'onPrimaryConfirm');
    component.onShellKeydown(keyEvent('ArrowRight'));
    expect(next).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('← siempre retrocede sin cobrar', () => {
    component.currentStep.set(2);
    fixture.detectChanges();
    const prev = spyOn(component, 'prevStep');
    const confirm = spyOn(component, 'onPrimaryConfirm');
    component.onShellKeydown(keyEvent('ArrowLeft'));
    expect(prev).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('Enter intermedio avanza con source enter', () => {
    const next = spyOn(component, 'attemptNextStep');
    component.onShellKeydown(keyEvent('Enter'));
    expect(next).toHaveBeenCalledOnceWith({ source: 'enter' });
  });

  it('Enter en terminal con gate abierto cobra', () => {
    component.currentStep.set(2); // Cobro, último: canSubmit stub = true
    fixture.detectChanges();
    expect(component.confirmDisabled()).toBeFalse();
    const confirm = spyOn(component, 'onPrimaryConfirm');
    component.onShellKeydown(keyEvent('Enter'));
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('V12: el botón Cobrar espera a que se recalcule el cupón', () => {
    component.currentStep.set(2);
    couponChecking.set(true);
    fixture.detectChanges();
    expect(component.confirmDisabled()).toBeTrue();
    couponChecking.set(false);
    expect(component.confirmDisabled()).toBeFalse();
  });

  it('Enter en terminal con gate cerrado destella y no cobra', () => {
    component.currentStep.set(2); // Cobro, último
    payStub().canSubmit.set(false);
    fixture.detectChanges();
    expect(component.confirmDisabled()).toBeTrue();
    const flash = spyOn(payStub(), 'flashValidation');
    const confirm = spyOn(component, 'onPrimaryConfirm');
    component.onShellKeydown(keyEvent('Enter'));
    expect(flash).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('QUI-1160: la venta de $0 rotula el CTA «Finalizar venta»; con cobro conserva su rótulo', () => {
    component.currentStep.set(2); // Cobro, último
    payStub().selectedMethodType.set('cash');
    fixture.detectChanges();
    expect(component.confirmLabel()).toBe('Cobrar');
    payStub().noCharge.set(true);
    fixture.detectChanges();
    expect(component.confirmLabel()).toBe('Finalizar venta');
    payStub().noCharge.set(false);
    fixture.detectChanges();
    expect(component.confirmLabel()).toBe('Cobrar');
  });

  it('Enter en el buscador de Cliente no avanza (solo busca)', () => {
    const next = spyOn(component, 'attemptNextStep');
    const confirm = spyOn(component, 'onPrimaryConfirm');
    component.onShellKeydown(keyEvent('Enter', searchTarget));
    expect(next).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('Enter sobre un botón deja el click nativo (no duplica)', () => {
    const next = spyOn(component, 'attemptNextStep');
    const confirm = spyOn(component, 'onPrimaryConfirm');
    component.onShellKeydown(keyEvent('Enter', buttonTarget));
    expect(next).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('Enter sobre SELECT nativo no avanza ni cobra y no previene el default', () => {
    // Paso intermedio (Cliente): sin el guard, este Enter avanzaría.
    expect(component.isLastStep()).toBeFalse();
    const next = spyOn(component, 'attemptNextStep');
    const confirm = spyOn(component, 'onPrimaryConfirm');
    const evt = keyEvent('Enter', selectTarget);
    let prevented = false;
    evt.preventDefault = () => {
      prevented = true;
    };
    component.onShellKeydown(evt);
    expect(next).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(prevented).toBeFalse();
  });

  // La app es ZONELESS: `zone.js/testing` no se carga, asi que `fakeAsync()`
  // lanza «zone-testing.js is needed for the fakeAsync() test helper» — y como
  // `fakeAsync(...)` se evalua al CARGAR el archivo (es el argumento de `it`),
  // ese throw tumbaba las diez pruebas del archivo, no solo esta. El
  // equivalente zoneless de `tick()` es `await fixture.whenStable()`.
  it('apertura (false→true) enfoca el panel del paso activo', async () => {
    const modal = fixture.debugElement.query(By.directive(ModalStub)).componentInstance as ModalStub;
    modal.closed.emit(); // X/Escape path delegates to the shell's existing close handler.
    fixture.detectChanges();
    fixture.componentRef.setInput('isOpen', false); // reflect the parent model in this isolated fixture
    fixture.detectChanges();
    await fixture.whenStable();
    const focus = spyOn(component as unknown as { focusActiveStepSoon: () => void }, 'focusActiveStepSoon');
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it('QUI-1224: abre con el tipo de venta del encabezado, y reabrir toma el que se cambió allí', async () => {
    const createdAt = new Date('2026-12-23T12:00:00.000Z');
    const reopen = async (choice: 'llevar' | 'enviar' | null) => {
      fixture.componentRef.setInput('isOpen', false);
      fixture.detectChanges();
      fixture.componentRef.setInput('headerEntrega', choice);
      fixture.componentRef.setInput('isOpen', true);
      fixture.detectChanges();
      await fixture.whenStable();
      wireStubs();
      fixture.detectChanges();
    };
    fixture.componentRef.setInput('cartState', checkoutCart(createdAt));
    fixture.componentRef.setInput('initialEntrega', 'llevar');
    await reopen('enviar');
    expect(component.entregaChoice()).toBe('enviar');
    expect(component.entregaPicked()).toBeTrue();
    await reopen('llevar');
    expect(component.entregaChoice()).toBe('llevar');
    // Sin encabezado (vista gráfica) se conserva lo elegido en el cobro.
    component.entregaChoice.set('enviar');
    await reopen(null);
    expect(component.entregaChoice()).toBe('enviar');
  });

  it('preserva envío, dirección, notas, cursor y collector al cerrar/reabrir el mismo checkout', async () => {
    const createdAt = new Date('2026-10-03T12:00:00.000Z');
    fixture.componentRef.setInput('isOpen', false);
    fixture.componentRef.setInput('cartState', checkoutCart(createdAt));
    fixture.componentRef.setInput('initialEntrega', 'enviar');
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    wireStubs();
    fixture.detectChanges();

    // The cashier changes lanes, then returns to delivery; the effective
    // intent is still delivery and the intervention witness remains true.
    component.entregaChoice.set('llevar');
    fixture.detectChanges();
    component.entregaChoice.set('enviar');
    fixture.detectChanges();
    wireStubs();
    fixture.detectChanges();
    component.goToStep(2);
    component.goToClienteSubStep(1);
    const shipping = (component as any).shippingStep() as ShippingStub;
    shipping.shipSubStep.set(1);
    shipping.shippingCost.set(2700);
    shipping.notes.set('Dejar en recepción');
    shipping.shippingContext.set({
      shippingAddress: { address_line1: 'Calle 1', city: 'Cali', latitude: 3.4, longitude: -76.5 },
      shippingAddressId: 33, shippingCost: 2700, manualShippingPrice: 2700,
      manualCostOverride: true, deliveryNotes: 'Dejar en recepción',
    });
    const payment = (component as any).paymentStep() as PaymentStub;
    payment.mode.set('credito');
    payment.subStep.set(1);
    payment.tipAmount.set(500);
    const cursor = component.currentStep();
    const clienteCursor = component.clienteSubStep();
    const contentEpoch = component.contentEpoch();
    const paymentResetKey = component.paymentResetKey();
    const focus = spyOn(component as unknown as { focusActiveStepSoon: () => void }, 'focusActiveStepSoon');

    const modal = fixture.debugElement.query(By.directive(ModalStub)).componentInstance as ModalStub;
    modal.closed.emit();
    fixture.detectChanges();
    fixture.componentRef.setInput('isOpen', false);
    fixture.detectChanges();
    await fixture.whenStable();
    // The parent recomputes this from the cart on every reopen; it must not
    // overwrite the operator's in-progress delivery choice for this identity.
    fixture.componentRef.setInput('initialEntrega', 'llevar');
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    wireStubs();
    fixture.detectChanges();

    expect(component.entregaChoice()).toBe('enviar');
    expect((component as any).entregaTouched()).toBeTrue();
    expect(component.unifiedDelivery()).toBeTrue(); // pos-envio-flujo: sin paso Envío
    expect(component.currentStep()).toBe(cursor);
    expect(component.clienteSubStep()).toBe(clienteCursor);
    expect(component.contentEpoch()).toBe(contentEpoch);
    expect(component.paymentResetKey()).toBe(paymentResetKey);
    expect((component as any).shippingStep()).toBe(shipping);
    expect((component as any).paymentStep()).toBe(payment);
    expect(shipping.shippingCost()).toBe(2700);
    expect(shipping.notes()).toBe('Dejar en recepción');
    expect(shipping.shippingContext()).toEqual(jasmine.objectContaining({
      shippingAddressId: 33, manualShippingPrice: 2700,
      deliveryNotes: 'Dejar en recepción',
    }));
    expect(payment.mode()).toBe('credito');
    expect(payment.subStep()).toBe(1);
    expect(payment.tipAmount()).toBe(500);
    expect(focus).toHaveBeenCalledTimes(1);

    component.onModalClosed(); // Escape/cancel callback from the shared modal.
    fixture.componentRef.setInput('isOpen', false);
    fixture.detectChanges();
    fixture.componentRef.setInput('initialEntrega', 'llevar');
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(component.entregaChoice()).toBe('enviar');
    expect(focus).toHaveBeenCalledTimes(2);
  });

  it('no resembra el mismo carrito, pero inicia nuevas identidades de carrito y mesa', () => {
    const createdAt = new Date('2026-10-03T12:00:00.000Z');
    fixture.componentRef.setInput('isOpen', false);
    fixture.componentRef.setInput('cartState', checkoutCart(createdAt));
    fixture.componentRef.setInput('initialEntrega', 'enviar');
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    component.entregaChoice.set('llevar');
    component.goToStep(1);
    component.goToClienteSubStep(1);
    fixture.detectChanges();
    const firstEpoch = component.contentEpoch();

    fixture.componentRef.setInput('initialEntrega', 'enviar');
    fixture.componentRef.setInput('cartState', checkoutCart(createdAt, {
      items: [{ product: { id: '7', name: 'Producto' }, quantity: 3,
        unitPrice: 1000, finalPrice: 1000, totalPrice: 3000, taxAmount: 0 }],
      customer: { id: 100, first_name: 'Otra cliente' }, summary: { total: 3000 },
    }));
    fixture.detectChanges();
    expect(component.entregaChoice()).toBe('llevar');
    expect(component.currentStep()).toBe(1);
    expect(component.clienteSubStep()).toBe(1);
    expect(component.contentEpoch()).toBe(firstEpoch);

    fixture.componentRef.setInput('cartState', checkoutCart(new Date('2026-10-04T12:00:00.000Z')));
    fixture.detectChanges();
    expect(component.entregaChoice()).toBe('enviar');
    expect(component.currentStep()).toBe(0);
    expect(component.clienteSubStep()).toBe(0);
    expect(component.contentEpoch()).toBe(firstEpoch + 1);

    component.goToStep(2);
    fixture.detectChanges();
    const afterNewCartEpoch = component.contentEpoch();
    fixture.componentRef.setInput('initialEntrega', 'llevar');
    fixture.componentRef.setInput('tableId', 42);
    fixture.detectChanges();
    expect(component.entregaChoice()).toBe('enviar');
    expect(component.currentStep()).toBe(2);
    expect(component.contentEpoch()).toBe(afterNewCartEpoch);

    // A second concrete table identity is a new flow; a table session's
    // null→id promotion above is instead a continuation of the same checkout.
    fixture.componentRef.setInput('tableId', 15);
    fixture.detectChanges();
    expect(component.entregaChoice()).toBe('mesa');
    expect(component.currentStep()).toBe(0);
    expect(component.contentEpoch()).toBe(afterNewCartEpoch + 1);
  });

  it('vaciar la última línea inicia flujo nuevo aunque createdAt no cambie', () => {
    const createdAt = new Date('2026-10-03T12:00:00.000Z');
    fixture.componentRef.setInput('isOpen', false);
    fixture.componentRef.setInput('cartState', checkoutCart(createdAt));
    fixture.componentRef.setInput('initialEntrega', 'llevar');
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    component.entregaChoice.set('enviar');
    component.goToStep(2);
    fixture.detectChanges();
    wireStubs();
    const epochBeforeClear = component.contentEpoch();

    fixture.componentRef.setInput('cartState', checkoutCart(createdAt, { items: [] }));
    fixture.detectChanges();
    expect(component.entregaChoice()).toBe('llevar');
    expect(component.currentStep()).toBe(0);
    expect(component.stepKeys()).not.toContain('envio');
    expect(component.contentEpoch()).toBe(epochBeforeClear + 1);

    fixture.componentRef.setInput('cartState', checkoutCart(createdAt));
    fixture.detectChanges();
    expect(component.entregaChoice()).toBe('llevar');
    expect(component.currentStep()).toBe(0);
    expect(component.stepKeys()).not.toContain('envio');
    expect(component.contentEpoch()).toBe(epochBeforeClear + 1);
  });

  it('después de finalizar el próximo open siembra una nueva preselección sin reset doble', () => {
    fixture.componentRef.setInput('isOpen', false);
    fixture.componentRef.setInput('cartState', checkoutCart(new Date('2026-10-03T12:00:00.000Z')));
    fixture.componentRef.setInput('initialEntrega', 'enviar');
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    component.goToStep(2);
    const beforeFinalize = component.contentEpoch();

    component.onCheckoutCompleted({ order: { id: 700 } });

    expect(component.entregaChoice()).toBe('llevar');
    expect(component.currentStep()).toBe(0);
    expect(component.contentEpoch()).toBe(beforeFinalize + 1);
    fixture.componentRef.setInput('isOpen', false);
    fixture.detectChanges();
    fixture.componentRef.setInput('initialEntrega', 'mesa');
    fixture.componentRef.setInput('cartState', checkoutCart(new Date('2026-10-04T12:00:00.000Z')));
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();

    expect(component.entregaChoice()).toBe('mesa');
    expect(component.currentStep()).toBe(0);
    expect(component.contentEpoch()).toBe(beforeFinalize + 1);
  });

  describe('QUI-576 — certificado de retención del cliente agente retenedor', () => {
    const withWithholding = (amount: number) =>
      checkoutCart(new Date('2026-10-03T12:00:00.000Z'), {
        summary: { total: 100000, withholdingAmount: amount },
      });

    it('pickup/multimétodo: finishSale recibe el order.id de la venta y luego limpia (resetState)', () => {
      fixture.componentRef.setInput('cartState', withWithholding(2500));
      fixture.detectChanges();
      payStub().withholdingToCollect.set(2500);
      const callOrder: string[] = [];
      certificateMock.finishSale.and.callFake(() => callOrder.push('finishSale'));
      certificateMock.clearPending.and.callFake(() => callOrder.push('clearPending'));

      component.onCheckoutCompleted({ order: { id: 700 } });

      expect(certificateMock.finishSale).toHaveBeenCalledOnceWith(700, true);
      expect(certificateMock.clearPending).toHaveBeenCalled();
      expect(callOrder.indexOf('finishSale')).toBeGreaterThanOrEqual(0);
      expect(callOrder.indexOf('finishSale')).toBeLessThan(callOrder.lastIndexOf('clearPending'));
    });

    it('venta a crédito (el cobro no se reduce): el aviso y la subida usan la retención de la venta', () => {
      fixture.componentRef.setInput('cartState', withWithholding(2500));
      fixture.detectChanges();
      payStub().withholdingToCollect.set(0);

      expect(component.withholdingToCollect()).toBe(0);
      expect(component.saleWithholding()).toBe(2500);

      component.onCheckoutCompleted({ order: { id: 701 } });

      expect(certificateMock.finishSale).toHaveBeenCalledOnceWith(701, true);
    });

    it('envío contra entrega: finishSale recibe el order.id con la retención de la venta y luego limpia', () => {
      fixture.componentRef.setInput('cartState', withWithholding(1800));
      fixture.detectChanges();
      payStub().withholdingToCollect.set(0);

      component.onShippingCompleted({ order: { id: 702 } });

      expect(certificateMock.finishSale).toHaveBeenCalledOnceWith(702, true);
      expect(certificateMock.clearPending).toHaveBeenCalled();
    });

    it('venta sin retención: applies=false (el archivo se descarta)', () => {
      fixture.componentRef.setInput('cartState', withWithholding(0));
      fixture.detectChanges();

      component.onCheckoutCompleted({ order: { id: 703 } });

      expect(certificateMock.finishSale).toHaveBeenCalledOnceWith(703, false);
    });

    it('Wompi (respuesta sin order): finishSale recibe undefined para no subir', () => {
      fixture.componentRef.setInput('cartState', withWithholding(2500));
      fixture.detectChanges();

      component.onCheckoutCompleted({ success: true, transactionId: 'wompi-1' });

      expect(certificateMock.finishSale).toHaveBeenCalledOnceWith(undefined, true);
    });

    it('borrador (create-draft): la venta no lleva retención', () => {
      fixture.componentRef.setInput('mode', 'create-draft');
      fixture.componentRef.setInput('cartState', withWithholding(2500));
      fixture.detectChanges();

      expect(component.saleWithholding()).toBe(0);
    });
  });

  it('adoptar la orden del checkout abierto y abrir la mesa no reinicia su elección', () => {
    const createdAt = new Date('2026-10-03T12:00:00.000Z');
    fixture.componentRef.setInput('isOpen', false);
    fixture.componentRef.setInput('cartState', checkoutCart(createdAt));
    fixture.componentRef.setInput('initialEntrega', 'enviar');
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    component.entregaChoice.set('enviar');
    component.goToStep(2);
    fixture.detectChanges();
    const epoch = component.contentEpoch();

    fixture.componentRef.setInput('tableId', 15);
    fixture.detectChanges();
    expect(component.entregaChoice()).toBe('enviar');
    expect(component.currentStep()).toBe(2);
    expect(component.contentEpoch()).toBe(epoch);

    fixture.componentRef.setInput('cartState', checkoutCart(createdAt, {
      linkedOrderId: 700, shippingContext: { orderId: 700 },
    }));
    fixture.detectChanges();
    expect(component.entregaChoice()).toBe('enviar');
    expect(component.currentStep()).toBe(2);
    expect(component.contentEpoch()).toBe(epoch);

    fixture.componentRef.setInput('tableId', 42);
    fixture.detectChanges();
    expect(component.entregaChoice()).toBe('enviar');
    expect(component.currentStep()).toBe(2);
    expect(component.contentEpoch()).toBe(epoch);

    fixture.componentRef.setInput('editingOrderId', 701);
    fixture.detectChanges();
    expect(component.entregaChoice()).toBe('enviar');
    expect(component.currentStep()).toBe(0);
    expect(component.contentEpoch()).toBe(epoch + 1);
  });

  it('reabrir con otra orden cargada mientras estaba cerrado siembra el nuevo delivery', () => {
    const createdAt = new Date('2026-10-03T12:00:00.000Z');
    fixture.componentRef.setInput('isOpen', false);
    fixture.componentRef.setInput('initialEntrega', 'llevar');
    fixture.componentRef.setInput('cartState', checkoutCart(createdAt, {
      linkedOrderId: 700, shippingContext: { orderId: 700, deliveryType: 'direct_delivery' },
    }));
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    expect(component.entregaChoice()).toBe('llevar');
    component.goToStep(1);
    const previousEpoch = component.contentEpoch();

    fixture.componentRef.setInput('isOpen', false);
    fixture.detectChanges();
    fixture.componentRef.setInput('initialEntrega', 'enviar');
    fixture.componentRef.setInput('cartState', checkoutCart(createdAt, {
      linkedOrderId: 701, shippingContext: { orderId: 701, deliveryType: 'home_delivery' },
    }));
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();

    expect(component.entregaChoice()).toBe('enviar');
    expect(component.unifiedDelivery()).toBeTrue(); // pos-envio-flujo: sin paso Envío
    expect(component.currentStep()).toBe(0);
    expect(component.contentEpoch()).toBe(previousEpoch + 1);
  });

  it('evento ya consumido (radiogroup Tipo) no navega doble', () => {
    const next = spyOn(component, 'attemptNextStep');
    const evt = keyEvent('ArrowRight');
    Object.defineProperty(evt, 'defaultPrevented', { value: true });
    component.onShellKeydown(evt);
    expect(next).not.toHaveBeenCalled();
  });

  it('con modal cerrado el teclado no hace nada', () => {
    fixture.componentRef.setInput('isOpen', false);
    fixture.detectChanges();
    const next = spyOn(component, 'attemptNextStep');
    const prev = spyOn(component, 'prevStep');
    const confirm = spyOn(component, 'onPrimaryConfirm');
    component.onShellKeydown(keyEvent('ArrowRight'));
    component.onShellKeydown(keyEvent('ArrowLeft'));
    component.onShellKeydown(keyEvent('Enter'));
    expect(next).not.toHaveBeenCalled();
    expect(prev).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('flechas jamás disparan submit en modo crédito (intermedio o terminal)', () => {
    payStub().mode.set('credito');
    fixture.detectChanges();
    // Terminal.
    component.currentStep.set(2);
    fixture.detectChanges();
    const confirm = spyOn(component, 'onPrimaryConfirm');
    const next = spyOn(component, 'attemptNextStep');
    component.onShellKeydown(keyEvent('ArrowRight'));
    expect(next).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    // Vía attemptNextStep real con source arrows en Cobro.
    next.and.callThrough();
    component.attemptNextStep({ source: 'arrows' });
    expect(confirm).not.toHaveBeenCalled();
    // Y con Enter sí llega al CTA (misma rama, otra fuente).
    component.attemptNextStep({ source: 'enter' });
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('flechas consumen el avance del sub-wizard sin llegar al submit (crédito)', () => {
    payStub().mode.set('credito');
    payStub().advanceRet = true; // hay sub-paso por avanzar (Forma→Plan)
    component.currentStep.set(2);
    fixture.detectChanges();
    const confirm = spyOn(component, 'onPrimaryConfirm');
    component.attemptNextStep({ source: 'arrows' });
    expect(confirm).not.toHaveBeenCalled();
  });

  it('Enter sí cobra en modo crédito con gate válido', () => {
    payStub().mode.set('credito');
    component.currentStep.set(2);
    fixture.detectChanges();
    const confirm = spyOn(component, 'onPrimaryConfirm');
    component.onShellKeydown(keyEvent('Enter'));
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('matriz Entrega: venta inmediata y programada ordenan [Pedido, Cliente, Cobro] (sin paso Envío)', () => {
    component.entregaChoice.set('llevar');
    fixture.detectChanges();
    expect(component.stepKeys()).toEqual(['entrega', 'cliente', 'cobro']);
    expect(component.currentStepKey()).toBe('entrega');

    component.entregaChoice.set('mesa');
    fixture.detectChanges();
    expect(component.stepKeys()).toEqual(['entrega', 'cliente', 'cobro']);

    component.entregaChoice.set('enviar');
    fixture.detectChanges();
    // pos-envio-flujo — método, cliente y dirección viven en «Pedido».
    expect(component.stepKeys()).toEqual(['entrega', 'cliente', 'cobro']);
    expect(component.steps()[0].label).toBe('Pedido');

    // ADENDA-3: el pedido programado usa el mismo camino que la venta normal.
    scheduledMock.active.set(true);
    fixture.detectChanges();
    expect(component.stepKeys()).toEqual(['entrega', 'cliente', 'cobro']);
    expect(component.unifiedDelivery()).toBeTrue();

    scheduledMock.active.set(false);
    fixture.detectChanges();
    expect(component.stepKeys()).toEqual(['entrega', 'cliente', 'cobro']);
  });

  it('edición: mantiene Cliente visible al elegirlo para domicilio y valida detalles antes de Envío', () => {
    // pos-envio-flujo: la dirección junto a Cliente y el paso Envío siguen en la edición de órdenes.
    fixture.componentRef.setInput('mode', 'edit');
    fixture.componentRef.setInput('editingOrderId', 700);
    fixture.detectChanges();
    component.entregaChoice.set('enviar');
    component.currentStep.set(1);
    component.clienteSubStep.set(1);
    fixture.detectChanges();
    wireStubs();
    fixture.detectChanges();
    const ship = fixture.debugElement.query(By.directive(ShippingStub)).componentInstance as ShippingStub;
    ship.detailsComplete = false; // the address is still missing
    const validate = spyOn(ship, 'validateDetailsForCliente').and.returnValue(false);
    component.onSelectCustomerAndAdvance({ id: 99, first_name: 'Ana' } as any);
    expect(component.currentStep()).toBe(1);
    fixture.componentRef.setInput('cartState', { customer: { id: 99, first_name: 'Ana' }, items: [{ id: 1, product: { name: 'Producto' } }], summary: { total: 10 } });
    fixture.detectChanges();
    component.attemptNextStep();
    expect(validate).toHaveBeenCalled();
    expect(component.currentStep()).toBe(1);
    validate.and.returnValue(true);
    component.attemptNextStep();
    expect(component.currentStep()).toBe(2);
  });

  it('ADENDA-3 §9 · edición: Enter/«Continuar» en Pedido avanza un paso como en develop (no salta Cliente) y el buscador no elige con Enter', () => {
    fixture.componentRef.setInput('mode', 'edit');
    fixture.componentRef.setInput('editingOrderId', 700);
    fixture.componentRef.setInput('cartState', { customer: { id: 99, first_name: 'Ana' }, items: [{ id: 1, product: { name: 'Producto' } }], summary: { total: 10 } });
    fixture.detectChanges();
    component.entregaChoice.set('llevar');
    component.currentStep.set(0);
    fixture.detectChanges();
    wireStubs();
    fixture.detectChanges();
    expect(component.unifiedFlow()).toBeFalse();
    component.attemptNextStep();
    expect(component.currentStepKey()).toBe('cliente');

    component.clienteSubStep.set(1);
    fixture.componentRef.setInput('cartState', { customer: null, items: [{ id: 1, product: { name: 'Producto' } }], summary: { total: 10 } });
    fixture.detectChanges();
    const selectors = fixture.debugElement.queryAll(By.directive(CustomerSelectorStub));
    expect(selectors.length).toBeGreaterThan(0);
    for (const sel of selectors) {
      expect((sel.componentInstance as CustomerSelectorStub).enterPicksHighlighted()).toBeFalse();
    }
  });

  it('edición: tras resolver un cliente de domicilio, el siguiente clic valida dirección sin resolverlo otra vez', () => {
    fixture.componentRef.setInput('mode', 'edit');
    fixture.componentRef.setInput('editingOrderId', 700);
    fixture.detectChanges();
    component.entregaChoice.set('enviar');
    component.currentStep.set(1);
    component.clienteSubStep.set(1);
    fixture.detectChanges();
    wireStubs();
    fixture.detectChanges();
    const selector = fixture.debugElement.query(By.directive(CustomerSelectorStub)).componentInstance as CustomerSelectorStub;
    bindSlot('customerSelector', selector);
    const ship = fixture.debugElement.query(By.directive(ShippingStub)).componentInstance as ShippingStub;
    let identifiers = true;
    spyOn(selector, 'hasFormIdentifiers').and.callFake(() => identifiers);
    const resolve = spyOn(selector, 'resolveIfNeeded').and.callFake(() => {
      identifiers = false; // The real selector resets its form after a successful resolution.
      selector.customerSelected.emit({ id: 99, first_name: 'Ana' });
      return of(true);
    });
    ship.detailsComplete = false; // the address is still missing
    const validate = spyOn(ship, 'validateDetailsForCliente').and.returnValue(false);

    component.attemptNextStep();
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(component.currentStep()).toBe(1);
    fixture.componentRef.setInput('cartState', {
      customer: { id: 99, first_name: 'Ana' }, items: [{ id: 1, product: { name: 'Producto' } }], summary: { total: 10 },
    });
    fixture.detectChanges();
    component.attemptNextStep();
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(component.currentStep()).toBe(1);
    validate.and.returnValue(true);
    component.attemptNextStep();
    expect(component.currentStep()).toBe(2);
  });

  it('edición: proyecta los detalles de domicilio del único componente Envío junto al cliente', () => {
    fixture.componentRef.setInput('mode', 'edit');
    fixture.componentRef.setInput('editingOrderId', 700);
    fixture.detectChanges();
    component.entregaChoice.set('enviar');
    fixture.componentRef.setInput('cartState', {
      customer: { id: 99, first_name: 'Ana' }, items: [{ id: 1, product: { name: 'Producto' } }], summary: { total: 10 },
    });
    component.currentStep.set(1);
    component.clienteSubStep.set(1);
    fixture.detectChanges();
    wireStubs();
    fixture.detectChanges();
    const projected = fixture.nativeElement.querySelector('.projected-delivery') as HTMLElement | null;
    expect(projected?.textContent).toContain('Dirección junto al cliente');
    expect(projected?.closest('.step-panel')?.classList.contains('step-hidden')).toBeFalse();
    expect(fixture.debugElement.queryAll(By.directive(ShippingStub)).length).toBe(1);
  });

  describe('QUI-1080 — resumen de cobro con productos por peso', () => {
    const line = (overrides: Record<string, unknown>) => ({
      product: { id: '1', name: 'Producto' },
      quantity: 1, unitPrice: 0, finalPrice: 0, totalPrice: 0, taxAmount: 0,
      ...overrides,
    });
    // La línea tal como la arma el carrito al agregar (`pos-cart.service.ts`
    // `addToCart`): desde la ronda 2 anota `sale_unit_dimension`, que decide
    // si es medible. Sin ella el fixture no era la línea real de 300 g.
    const meat = () =>
      line({
        product: { id: '1', name: 'Carne' },
        quantity: 300,
        sale_unit_code: 'g',
        stock_units_per_sale_unit: 1,
        sale_unit_dimension: 'mass',
        price_unit_code: 'kg',
        price_unit_quantity: 1000,
      });
    const soda = () => line({ product: { id: '2', name: 'Gaseosa' }, quantity: 2 });
    // Huevos: stock en "und", vendidos por docena (count, factor 12).
    const eggs = () =>
      line({
        product: { id: '4', name: 'Huevos' },
        quantity: 24,
        sale_unit_code: 'docena',
        stock_units_per_sale_unit: 12,
        sale_unit_dimension: 'count',
        price_unit_code: 'und',
      });
    const render = (items: unknown[], totalItems: number) => {
      fixture.componentRef.setInput('cartState', {
        items, customer: null, summary: { total: 10, itemCount: items.length, totalItems },
      });
      fixture.detectChanges();
    };
    const qtyTexts = (): string[] =>
      Array.from(fixture.nativeElement.querySelectorAll('.product-qty') as NodeListOf<HTMLElement>)
        .map((el) => el.textContent!.trim());
    const cantidad = (): string => {
      const rows = Array.from(
        fixture.nativeElement.querySelectorAll('.summary-row') as NodeListOf<HTMLElement>,
      );
      const row = rows.find((r) => r.textContent!.includes('Cantidad'))!;
      return row.querySelector('.summary-value')!.textContent!.trim();
    };

    it('la línea pesada en gramos se ve "300 g", no "x300"', () => {
      render([meat()], 300);
      expect(qtyTexts()).toEqual(['300 g']);
    });

    it('carrito mixto (300 g de carne + 2 gaseosas): Cantidad 3, no 302', () => {
      render([meat(), soda()], 302);
      expect(qtyTexts()).toEqual(['300 g', 'x2']);
      expect(cantidad()).toBe('3');
    });

    it('solo productos por unidad: igual que antes ("x2", Cantidad = totalItems)', () => {
      render([soda(), line({ product: { id: '3', name: 'Pan' }, quantity: 3 })], 5);
      expect(qtyTexts()).toEqual(['x2', 'x3']);
      expect(cantidad()).toBe('5');
    });

    it('28A: 2 docenas se ven «2 docena» y cuentan sus piezas (Cantidad 24)', () => {
      render([eggs()], 24);
      expect(qtyTexts()).toEqual(['2 docena']);
      expect(cantidad()).toBe('24');
    });

    it('28A: 300 g + 2 docenas + 2 gaseosas: Cantidad 27 (1 + 24 + 2)', () => {
      render([meat(), eggs(), soda()], 326);
      expect(qtyTexts()).toEqual(['300 g', '2 docena', 'x2']);
      expect(cantidad()).toBe('27');
    });
  });

  describe('panel único: secciones que se ordenan solas (S1, S10)', () => {
    const quickSettings = { allow_anonymous_sales: true, anonymous_sales_as_default: true };

    /**
     * Abre el cobro. rafael-bugs: al abrir nada viene elegido; salvo
     * `picked: false`, el ayudante hace la elección del cajero (Para llevar +
     * Consumidor final) para probar lo que viene después.
     */
    const open = (cart: Record<string, unknown> = {}, opts: { picked?: boolean } = {}): void => {
      fixture.componentRef.setInput('cartState', checkoutCart(new Date('2026-12-08T12:00:00.000Z'), cart));
      posSettings.set(quickSettings);
      fixture.detectChanges();
      wireStubs();
      fixture.detectChanges();
      if (opts.picked !== false) cashierPicks();
      cashierSeesPanel(component);
    };

    /** El cajero eligió el tipo de pedido y el cliente (consumidor final). */
    const cashierPicks = (): void => {
      component.entregaPicked.set(true);
      component.clientePicked.set(true);
      fixture.detectChanges();
    };

    const emitCta = (cta: Record<string, unknown>): void => {
      (payStub().ctaChange as unknown as { emit: (v: unknown) => void }).emit(cta);
      fixture.detectChanges();
    };

    const sectionState = (key: string): string => {
      const el = fixture.nativeElement.querySelector(`section.cs[data-section="${key}"]`) as HTMLElement;
      return ['cs--open', 'cs--done', 'cs--todo', 'cs--optional'].find((c) => el.classList.contains(c)) ?? '';
    };

    it('la venta rápida abre directo en Cobro: Pedido y Cliente quedan contraídos en verde con «Editar»', () => {
      open({ customer: null });

      expect(component.currentStepKey()).toBe('cobro');
      expect(sectionState('entrega')).toBe('cs--done');
      expect(sectionState('cliente')).toBe('cs--done');
      expect(sectionState('cobro')).toBe('cs--open');
      const summaries = [...fixture.nativeElement.querySelectorAll('.cs--done .cs-summary')].map(
        (e: HTMLElement) => e.textContent?.trim(),
      );
      expect(summaries).toEqual(['Para llevar', 'Consumidor final']);
      const edits = [...fixture.nativeElement.querySelectorAll('.cs--done .cs-edit')] as HTMLButtonElement[];
      expect(edits.map((b) => b.textContent?.trim())).toEqual(['Editar', 'Cambiar']);
    });

    it('«Editar» reabre la sección y las siguientes quedan como filas tenues', () => {
      open({ customer: null });

      (fixture.nativeElement.querySelector('.cs--done .cs-edit') as HTMLButtonElement).click();
      fixture.detectChanges();

      expect(component.currentStepKey()).toBe('entrega');
      expect(sectionState('entrega')).toBe('cs--open');
      expect(sectionState('cliente')).toBe('cs--todo');
      expect(sectionState('cobro')).toBe('cs--todo');
    });

    /** Cancela el cobro, deja el encabezado en `choice` y vuelve a pulsar F9. */
    const cancelAndReopen = async (choice: 'llevar' | 'enviar' | 'mesa' | null): Promise<void> => {
      fixture.componentRef.setInput('isOpen', false);
      fixture.detectChanges();
      fixture.componentRef.setInput('headerEntrega', choice);
      fixture.componentRef.setInput('isOpen', true);
      fixture.detectChanges();
      await fixture.whenStable();
      wireStubs();
      fixture.detectChanges();
    };
    const withRegisteredCustomer = { customer: { id: 7, first_name: 'Ana', last_name: 'Ruiz' } };

    it('V11: tocar «Para llevar» arriba tras cancelar cuenta como elegido y F9 abre en la forma de pago', async () => {
      open(withRegisteredCustomer, { picked: false });
      expect(component.currentStepKey()).toBe('entrega');

      await cancelAndReopen('llevar');

      expect(component.entregaPicked()).toBeTrue();
      expect(component.currentStepKey()).toBe('cobro');
    });

    it('V11: si no se tocó nada arriba, vuelve a preguntar', async () => {
      open(withRegisteredCustomer, { picked: false });

      await cancelAndReopen(null);

      expect(component.entregaPicked()).toBeFalse();
      expect(component.currentStepKey()).toBe('entrega');
    });

    it('V11: cambiar entre domicilio, mesa y «Para llevar» respeta lo último tocado', async () => {
      open(withRegisteredCustomer, { picked: false });

      await cancelAndReopen('enviar');
      expect(component.entregaChoice()).toBe('enviar');
      expect(component.currentStepKey()).toBe('cobro'); // el envío del doble ya viene completo
      const shipping = fixture.debugElement.query(By.directive(ShippingStub)).componentInstance as ShippingStub;
      shipping.selectedShippingMethod.set(null);
      fixture.detectChanges();
      expect(component.currentStepKey()).toBe('entrega'); // falta el método de envío
      await cancelAndReopen('mesa');
      expect(component.entregaChoice()).toBe('mesa');
      expect(component.entregaPicked()).toBeTrue();
      await cancelAndReopen('llevar');
      expect(component.entregaChoice()).toBe('llevar');
      expect(component.currentStepKey()).toBe('cobro');
    });

    it('V11: reabrir sin tocar otra cosa conserva la sección donde iba el cajero', async () => {
      open(withRegisteredCustomer, { picked: false });
      await cancelAndReopen('llevar');
      component.goToStep(component.stepKeys().indexOf('cliente'));

      await cancelAndReopen('llevar');

      expect(component.currentStepKey()).toBe('cliente');
    });

    it('V11: una venta nueva no hereda lo elegido', async () => {
      open(withRegisteredCustomer, { picked: false });
      await cancelAndReopen('llevar');

      // Al vaciarse el carrito el encabezado vuelve a «sin elegir».
      fixture.componentRef.setInput('cartState', checkoutCart(new Date('2026-12-08T13:00:00.000Z'), withRegisteredCustomer));
      await cancelAndReopen(null);

      expect(component.entregaPicked()).toBeFalse();
      expect(component.currentStepKey()).toBe('entrega');
    });

    it('rafael-bugs: al abrir el cobro nada viene elegido (Pedido abierto, Cliente y Cobro pendientes)', () => {
      open({ customer: null }, { picked: false });

      expect(component.currentStepKey()).toBe('entrega');
      expect(sectionState('entrega')).toBe('cs--open');
      expect(sectionState('cliente')).toBe('cs--todo');
      expect(sectionState('cobro')).toBe('cs--todo');
      expect(fixture.nativeElement.querySelectorAll('.cs--done').length).toBe(0);
      expect(component.clienteChosen()).toBeFalse();
      expect((fixture.debugElement.query(By.directive(EntregaStub)).componentInstance as EntregaStub).picked()).toBeFalse();
    });

    it('Rafael 15:21: tras Pedido, Cliente queda ABIERTO con «Consumidor final» marcado y no avanza solo', () => {
      open({ customer: null }, { picked: false });
      component.entregaPicked.set(true);
      fixture.detectChanges();

      expect(component.currentStepKey()).toBe('cliente');
      expect(sectionState('entrega')).toBe('cs--done');
      expect(sectionState('cliente')).toBe('cs--open');
      expect(sectionState('cobro')).toBe('cs--todo');
      expect(component.clienteChosen()).toBeFalse();
      expect(component.shownSaleMode()).toBe('anonymous');
      const checked = [
        ...fixture.nativeElement.querySelectorAll('[aria-label="Tipo de venta"] [aria-checked="true"]'),
      ] as HTMLElement[];
      expect(checked.length).toBe(1);
      expect(checked[0].textContent).toContain('Consumidor final');
    });

    it('Rafael 15:21: con «Consumidor final» marcado, «Continuar» lo confirma y sigue a Cobro', () => {
      open({ customer: null }, { picked: false });
      component.entregaPicked.set(true);
      fixture.detectChanges();

      component.attemptNextStep();
      fixture.detectChanges();

      expect(component.clienteChosen()).toBeTrue();
      expect(component.isAnonymousSale()).toBeTrue();
      expect(sectionState('cliente')).toBe('cs--done');
      expect(component.currentStepKey()).toBe('cobro');
    });

    it('Rafael 15:21: un clic en el «Consumidor final» ya marcado lo confirma y sigue a Cobro', () => {
      open({ customer: null }, { picked: false });
      component.entregaPicked.set(true);
      fixture.detectChanges();

      const anon = [
        ...fixture.nativeElement.querySelectorAll('[aria-label="Tipo de venta"] [role="radio"]'),
      ].find((b) => (b as HTMLElement).textContent?.includes('Consumidor final')) as HTMLButtonElement;
      anon.click();
      fixture.detectChanges();

      expect(sectionState('cliente')).toBe('cs--done');
      expect(component.currentStepKey()).toBe('cobro');
    });

    it('Rafael 15:21: sin Consumidor final por defecto en la tienda, nada viene marcado y «Continuar» no elige', () => {
      open({ customer: null }, { picked: false });
      posSettings.set({ allow_anonymous_sales: true, anonymous_sales_as_default: false });
      component.entregaPicked.set(true);
      fixture.detectChanges();

      expect(component.shownSaleMode()).toBeNull();
      component.attemptNextStep();
      expect(component.currentStepKey()).toBe('cliente');
      expect(component.clienteChosen()).toBeFalse();
    });

    const saleTypeRadio = (name: string): HTMLButtonElement =>
      [...fixture.nativeElement.querySelectorAll(
        'section.cs[data-section="cliente"] [aria-label="Tipo de venta"] [role="radio"]',
      )].find((b) => (b as HTMLElement).textContent?.includes(name)) as HTMLButtonElement;
    const clienteSelector = (): CustomerSelectorStub | null =>
      (fixture.debugElement
        .query(By.css('section.cs[data-section="cliente"]'))
        ?.query(By.directive(CustomerSelectorStub))?.componentInstance as CustomerSelectorStub) ?? null;

    it('Rafael 15:21: un clic en «Alias» abre de una vez el campo del alias', () => {
      open({ customer: null }, { picked: false });
      posSettings.set({ ...quickSettings, allow_alias_sales: true });
      component.entregaPicked.set(true);
      fixture.detectChanges();

      saleTypeRadio('Alias').click();
      fixture.detectChanges();

      const input = fixture.nativeElement.querySelector(
        'section.cs[data-section="cliente"] input[aria-label="Nombre o referencia de la venta"]',
      );
      expect(input).not.toBeNull();
      expect(component.currentStepKey()).toBe('cliente');
    });

    it('Rafael 15:21: un clic en «Cliente registrado» abre de una vez el buscador', () => {
      open({ customer: null }, { picked: false });
      component.entregaPicked.set(true);
      fixture.detectChanges();

      saleTypeRadio('Cliente registrado').click();
      fixture.detectChanges();

      expect(clienteSelector()).not.toBeNull();
    });

    it('Rafael 15:21: con un cliente ya puesto, un clic en «Cliente registrado» abre el buscador (no su tarjeta)', () => {
      open({ customer: { id: 7, first_name: 'Ana', last_name: 'Ruiz' } });
      component.goToStep(component.stepKeys().indexOf('cliente'));
      component.clienteSubStep.set(0);
      fixture.detectChanges();

      saleTypeRadio('Cliente registrado').click();
      fixture.detectChanges();

      expect(component.customerPickerOpen()).toBeTrue();
      expect(clienteSelector()?.initialView()).toBe('search');
    });

    const ana = { id: 7, first_name: 'Ana', last_name: 'Ruiz' };
    const editCliente = (): void => {
      (fixture.nativeElement.querySelector(
        'section.cs--done[data-section="cliente"] .cs-edit',
      ) as HTMLButtonElement).click();
      fixture.detectChanges();
    };

    it('4b: un clic en «Editar» de Cliente lleva directo al buscador (sin tarjetas intermedias)', () => {
      open({ customer: ana });
      expect(sectionState('cliente')).toBe('cs--done');

      editCliente();

      expect(sectionState('cliente')).toBe('cs--open');
      expect(component.customerPickerOpen()).toBeTrue();
      expect(clienteSelector()).not.toBeNull();
      expect(clienteSelector()?.initialView()).toBe('search');
      expect(fixture.nativeElement.querySelector('.cliente-collapsed')).toBeNull();
    });

    it('4b: «Volver» del buscador conserva el cliente y contrae Cliente otra vez', () => {
      open({ customer: ana });
      const cleared = jasmine.createSpy('cleared');
      const selected = jasmine.createSpy('selected');
      component.customerCleared.subscribe(cleared);
      component.customerSelected.subscribe(selected);
      editCliente();

      (clienteSelector()!.searchDismissed as unknown as { emit: () => void }).emit();
      fixture.detectChanges();

      expect(component.customerPickerOpen()).toBeFalse();
      expect(sectionState('cliente')).toBe('cs--done');
      expect(component.currentStepKey()).toBe('cobro');
      expect(component.cartState()?.customer).toEqual(jasmine.objectContaining({ id: 7 }));
      expect(cleared).not.toHaveBeenCalled();
      expect(selected).not.toHaveBeenCalled();
    });

    it('3: elegir otro cliente de la lista contrae Cliente sola', () => {
      open({ customer: ana });
      editCliente();
      const selected = jasmine.createSpy('selected');
      component.customerSelected.subscribe(selected);

      const beto = { id: 8, first_name: 'Beto', last_name: 'Paz' };
      (clienteSelector()!.customerSelected as unknown as { emit: (v: unknown) => void }).emit(beto);
      fixture.componentRef.setInput('cartState', checkoutCart(new Date('2026-12-08T12:00:00.000Z'), { customer: beto }));
      fixture.detectChanges();

      expect(selected).toHaveBeenCalledWith(beto);
      expect(component.customerPickerOpen()).toBeFalse();
      expect(sectionState('cliente')).toBe('cs--done');
      expect(component.currentStepKey()).toBe('cobro');
    });

    it('4b: «Editar» con alias abre directo el campo del alias', () => {
      open({ customer: null });
      posSettings.set({ ...quickSettings, allow_alias_sales: true });
      component.saleMode.set('alias');
      component.customerAlias.set('Mesa 5');
      fixture.detectChanges();
      component.editSection(component.stepKeys().indexOf('cliente'));
      fixture.detectChanges();

      const input = fixture.nativeElement.querySelector(
        'section.cs[data-section="cliente"] input[aria-label="Nombre o referencia de la venta"]',
      ) as HTMLInputElement;
      expect(input).not.toBeNull();
      expect(input.value).toBe('Mesa 5');
    });

    describe('QUI-1255 — fila Cliente hecha con «Cambiar» y «Editar»', () => {
      const camila: PosCustomer = {
        id: 7,
        email: 'camila@test.co',
        first_name: 'Camila',
        last_name: 'Torres',
        phone: '3001112233',
        document_type: 'CC',
        document_number: '52123456',
        created_at: new Date('2026-01-01'),
        updated_at: new Date('2026-12-01T10:00:00Z'),
      };

      const clienteButtons = (): HTMLButtonElement[] => [
        ...(fixture.nativeElement.querySelectorAll(
          'section.cs--done[data-section="cliente"] .cs-edit',
        ) as NodeListOf<HTMLButtonElement>),
      ];

      it('cliente registrado con permiso store:customers:update muestra «Cambiar» y «Editar» (Pedido conserva «Editar»)', () => {
        authPermissions.set(['store:customers:update']);
        open({ customer: camila });

        expect(sectionState('cliente')).toBe('cs--done');
        expect(clienteButtons().map((b) => b.textContent?.trim())).toEqual([
          'Cambiar',
          'Editar',
        ]);
        const pedidoBtn = fixture.nativeElement.querySelector(
          'section.cs--done[data-section="entrega"] .cs-edit',
        ) as HTMLButtonElement;
        expect(pedidoBtn.textContent?.trim()).toBe('Editar');
      });

      it('sin permiso store:customers:update (p. ej. cajero) oculta «Editar» y deja solo «Cambiar»', () => {
        authPermissions.set([]);
        authRoles.set(['cashier']);
        open({ customer: camila });

        expect(clienteButtons().map((b) => b.textContent?.trim())).toEqual(['Cambiar']);
        expect(
          fixture.nativeElement.querySelector('[data-testid="cliente-quick-edit-btn"]'),
        ).toBeNull();
      });

      it('venta anónima, Alias y registro compartido 222222222222 ocultan «Editar» incluso con permiso', () => {
        authPermissions.set(['store:customers:update']);

        // Anónima
        open({ customer: null });
        expect(clienteButtons().map((b) => b.textContent?.trim())).toEqual(['Cambiar']);

        // Alias
        posSettings.set({ ...quickSettings, allow_alias_sales: true });
        component.saleMode.set('alias');
        component.customerAlias.set('Mesa 5');
        fixture.detectChanges();
        expect(clienteButtons().map((b) => b.textContent?.trim())).toEqual(['Cambiar']);

        // Registro compartido DIAN 222222222222
        open({ customer: { ...camila, id: 999, document_number: '222222222222' } });
        expect(clienteButtons().map((b) => b.textContent?.trim())).toEqual(['Cambiar']);
      });

      it('«Editar» abre el formulario inline sin cambiar de paso; al guardar emite customerUpdated y refresca el resumen', () => {
        authPermissions.set(['store:customers:update']);
        open({ customer: camila });
        const updatedSpy = jasmine.createSpy('customerUpdated');
        const selectedSpy = jasmine.createSpy('customerSelected');
        component.customerUpdated.subscribe(updatedSpy);
        component.customerSelected.subscribe(selectedSpy);

        (
          fixture.nativeElement.querySelector(
            '[data-testid="cliente-quick-edit-btn"]',
          ) as HTMLButtonElement
        ).click();
        fixture.detectChanges();

        expect(component.customerQuickEditOpen()).toBeTrue();
        expect(component.currentStepKey()).toBe('cobro');
        expect(
          fixture.nativeElement.querySelector('[data-testid="customer-quick-edit-stub"]'),
        ).not.toBeNull();

        const quickEditStub = fixture.debugElement.query(
          By.directive(CustomerQuickEditStub),
        ).componentInstance as CustomerQuickEditStub;
        const edited: PosCustomer = {
          ...camila,
          phone: '3009998877',
          updated_at: new Date('2026-12-14T18:00:00Z'),
        };
        quickEditStub.saved.emit(edited);
        fixture.componentRef.setInput(
          'cartState',
          checkoutCart(new Date('2026-12-08T12:00:00.000Z'), { customer: edited }),
        );
        fixture.detectChanges();

        expect(component.customerQuickEditOpen()).toBeFalse();
        expect(component.currentStepKey()).toBe('cobro');
        expect(updatedSpy).toHaveBeenCalledWith(edited);
        expect(selectedSpy).not.toHaveBeenCalled();
        const meta = fixture.nativeElement.querySelector(
          '[data-testid="cliente-done-meta"]',
        ) as HTMLElement | null;
        expect(meta?.textContent).toContain('3009998877');
      });

      // Que no se cierre el checkout se prueba con el `app-modal` real, abajo.
      it('Escape cierra la edición rápida inline sin avanzar pasos', () => {
        authPermissions.set(['store:customers:update']);
        open({ customer: camila });
        component.openCustomerQuickEdit();
        fixture.detectChanges();

        const quickEditEl = fixture.nativeElement.querySelector(
          'app-pos-customer-quick-edit',
        ) as HTMLElement;
        quickEditEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        fixture.detectChanges();

        expect(component.customerQuickEditOpen()).toBeFalse();
        expect(component.currentStepKey()).toBe('cobro');
      });

      // Revisión r2 (H2): `app-modal` escucha Escape en `document`, igual que el
      // shell. Con el modal de mentira esta prueba pasaba aunque la misma tecla
      // cerrara «Finalizar venta» con la edición a medias.
      it('con el app-modal real, Escape cierra solo la edición; el siguiente Escape sí cierra el checkout', async () => {
        TestBed.resetTestingModule();
        await mountShell(ModalComponent);
        authPermissions.set(['store:customers:update']);
        open({ customer: camila });
        const closedSpy = jasmine.createSpy('closed');
        component.closed.subscribe(closedSpy);
        const escapeFrom = (target: HTMLElement): void => {
          target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
          fixture.detectChanges();
        };

        // Con el foco dentro del formulario y con el foco perdido en `body`
        // (el botón «Editar» desaparece al abrirlo).
        for (const origin of ['app-pos-customer-quick-edit', 'body']) {
          component.openCustomerQuickEdit();
          fixture.detectChanges();
          escapeFrom(document.querySelector(origin) as HTMLElement);
          expect(component.customerQuickEditOpen()).withContext(origin).toBeFalse();
          expect(closedSpy).withContext(origin).not.toHaveBeenCalled();
          expect(document.querySelector('[data-vendix-modal-wrapper]')).withContext(origin).not.toBeNull();
        }

        escapeFrom(document.body);
        expect(closedSpy).toHaveBeenCalledTimes(1);
      });

      // Revisión r1 (H3): con la edición abierta, «Cobrar» cobraba (y
      // facturaba) con el documento anterior y descartaba la edición en silencio.
      it('con «Editar» abierto el pie no cobra ni guarda borrador: queda bloqueado con la pista hasta guardar o cancelar', () => {
        authPermissions.set(['store:customers:update']);
        open({ customer: camila });
        emitCta({ label: 'Cobrar $1000', disabled: false, hint: null, kind: 'pay' });
        payStub().canSubmit.set(true);
        fixture.detectChanges();
        const before = component.primaryCta();
        expect(before.disabled).toBeFalse();
        const submit = spyOn(payStub(), 'requestSubmit');

        component.openCustomerQuickEdit();
        fixture.detectChanges();

        const cta = fixture.nativeElement.querySelector('[data-testid="pos-primary-cta"]') as HTMLButtonElement;
        const ctaMobile = fixture.nativeElement.querySelector('[data-testid="pos-primary-cta-mobile"]') as HTMLButtonElement;
        const draft = fixture.nativeElement.querySelector('.footer-desktop .btn-draft') as HTMLButtonElement | null;
        expect(cta.disabled).toBeTrue();
        expect(ctaMobile.disabled).toBeTrue();
        expect(draft?.disabled).toBeTrue();
        expect(component.primaryCta().hint).toBe(CUSTOMER_QUICK_EDIT_PENDING_HINT);
        expect(
          (fixture.nativeElement.querySelector('.footer-desktop .footer-hint') as HTMLElement | null)?.textContent,
        ).toContain('Guarda o cancela la edición del cliente');

        component.onPrimaryAction();
        cta.click();
        expect(submit).not.toHaveBeenCalled();

        component.closeCustomerQuickEdit();
        fixture.detectChanges();

        expect(component.primaryCta()).toEqual(before);
        expect(cta.disabled).toBeFalse();
      });

      // Revisión r2 (H4): el «Editar» de Pedido descartaba lo escrito sin avisar.
      it('con «Editar» abierto el «Editar» de las otras secciones queda bloqueado y no descarta la edición', () => {
        authPermissions.set(['store:customers:update']);
        open({ customer: camila });
        const pedidoBtn = fixture.nativeElement.querySelector(
          'section.cs--done[data-section="entrega"] .cs-edit',
        ) as HTMLButtonElement;
        expect(pedidoBtn.disabled).toBeFalse();

        component.openCustomerQuickEdit();
        fixture.detectChanges();
        expect(pedidoBtn.disabled).toBeTrue();
        pedidoBtn.click();
        component.editSection(component.stepKeys().indexOf('entrega'));
        fixture.detectChanges();
        expect(component.customerQuickEditOpen()).toBeTrue();
        expect(component.currentStepKey()).toBe('cobro');

        component.closeCustomerQuickEdit();
        fixture.detectChanges();
        expect(pedidoBtn.disabled).toBeFalse();
        pedidoBtn.click();
        fixture.detectChanges();
        expect(component.currentStepKey()).toBe('entrega');
      });

      // Revisión r1 (H2): la dirección exige store:addresses:create/update y un
      // fallo solo de la dirección no puede dejar la venta con datos viejos.
      it('el desplegable de dirección depende de store:addresses:create/update y un guardado parcial refresca la venta sin cerrar la edición', () => {
        authPermissions.set(['store:customers:update']);
        open({ customer: camila });
        const updatedSpy = jasmine.createSpy('customerUpdated');
        component.customerUpdated.subscribe(updatedSpy);
        component.openCustomerQuickEdit();
        fixture.detectChanges();
        const quickEditStub = fixture.debugElement.query(
          By.directive(CustomerQuickEditStub),
        ).componentInstance as CustomerQuickEditStub;

        expect(quickEditStub.canEditBillingAddress()).toBeFalse();
        authPermissions.set(['store:customers:update', 'store:addresses:create', 'store:addresses:update']);
        fixture.detectChanges();
        expect(quickEditStub.canEditBillingAddress()).toBeTrue();

        const partialSpy = jasmine.createSpy('customerPartiallyUpdated');
        component.customerPartiallyUpdated.subscribe(partialSpy);
        const edited: PosCustomer = { ...camila, phone: '3009998877', updated_at: new Date('2026-12-14T18:00:00Z') };
        quickEditStub.partiallySaved.emit(edited);
        fixture.detectChanges();

        // Revisión r2 (H6): sin `customerUpdated`, que muestra el aviso de éxito.
        expect(partialSpy).toHaveBeenCalledOnceWith(edited);
        expect(updatedSpy).not.toHaveBeenCalled();
        expect(component.customerQuickEditOpen()).toBeTrue();
        expect(component.currentStepKey()).toBe('cobro');
      });

      it('Escape mientras se guarda no descarta la edición: la respuesta aún debe refrescar la venta', () => {
        authPermissions.set(['store:customers:update']);
        open({ customer: camila });
        component.openCustomerQuickEdit();
        fixture.detectChanges();
        const stub = fixture.debugElement.query(By.directive(CustomerQuickEditStub))
          .componentInstance as CustomerQuickEditStub;
        const escape = (): void => {
          (fixture.nativeElement.querySelector('app-pos-customer-quick-edit') as HTMLElement).dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
          );
          fixture.detectChanges();
        };

        stub.saving.set(true);
        escape();
        expect(component.customerQuickEditOpen()).toBeTrue();

        stub.saving.set(false);
        escape();
        expect(component.customerQuickEditOpen()).toBeFalse();
      });

      // Revisión r3 (H1): cerrar «Finalizar venta» conserva el estado (QUI-482).
      // Si al volver el formulario ya no se muestra, nada puede seguir
      // esperando a que el cajero lo guarde o lo cancele.
      describe('cerrar y reabrir el checkout con «Editar» abierto', () => {
        const quickEditForm = (): CustomerQuickEditStub | null =>
          (fixture.debugElement.query(By.directive(CustomerQuickEditStub))?.componentInstance as
            | CustomerQuickEditStub
            | undefined) ?? null;
        const changeBtn = (): HTMLButtonElement =>
          fixture.nativeElement.querySelector('[data-testid="cliente-change-btn"]') as HTMLButtonElement;
        const pedidoEditBtn = (): HTMLButtonElement =>
          fixture.nativeElement.querySelector(
            'section.cs--done[data-section="entrega"] .cs-edit',
          ) as HTMLButtonElement;
        const primaryBtn = (): HTMLButtonElement =>
          fixture.nativeElement.querySelector('[data-testid="pos-primary-cta"]') as HTMLButtonElement;
        const setCustomer = (customer: PosCustomer | null): void => {
          fixture.componentRef.setInput(
            'cartState',
            checkoutCart(new Date('2026-12-08T12:00:00.000Z'), { customer }),
          );
          fixture.detectChanges();
        };
        const setOpen = (isOpen: boolean): void => {
          fixture.componentRef.setInput('isOpen', isOpen);
          fixture.detectChanges();
        };
        /** Cobro listo, «Editar» abierto y el cajero cierra con «Cancelar» del pie. */
        const editThenClose = (): void => {
          authPermissions.set(['store:customers:update']);
          open({ customer: camila });
          emitCta({ label: 'Cobrar $1000', disabled: false, hint: null, kind: 'pay' });
          payStub().canSubmit.set(true);
          fixture.detectChanges();
          (
            fixture.nativeElement.querySelector('[data-testid="cliente-quick-edit-btn"]') as HTMLButtonElement
          ).click();
          fixture.detectChanges();
          expect(quickEditForm()).not.toBeNull();
          expect(primaryBtn().disabled).toBeTrue();
          (fixture.nativeElement.querySelector('.footer-desktop .btn-cancel') as HTMLButtonElement).click();
          setOpen(false);
        };

        it('A) sin cliente al volver: «Cobrar» y los «Editar» quedan libres y «Cambiar» abre Cliente', () => {
          editThenClose();
          setCustomer(null);
          setOpen(true);

          expect(quickEditForm()).toBeNull();
          expect(component.currentStepKey()).toBe('cobro');
          expect(primaryBtn().disabled).toBeFalse();
          expect(component.footerHint()).not.toBe(CUSTOMER_QUICK_EDIT_PENDING_HINT);
          expect(pedidoEditBtn().disabled).toBeFalse();

          changeBtn().click();
          fixture.detectChanges();
          expect(component.currentStepKey()).toBe('cliente');
          expect(sectionState('cliente')).toBe('cs--open');
        });

        it('B) reabierto como borrador: «Guardar» y el «Editar» visible no esperan una edición que no está', () => {
          editThenClose();
          fixture.componentRef.setInput('mode', 'create-draft');
          setOpen(true);

          expect(quickEditForm()).toBeNull();
          expect(component.checkoutActionsLocked()).toBeFalse();
          expect(component.primaryCta().disabled).toBeFalse();
          expect(component.footerHint()).not.toBe(CUSTOMER_QUICK_EDIT_PENDING_HINT);

          const step = component.currentStepKey();
          component.editSection(component.stepKeys().indexOf('entrega'));
          fixture.detectChanges();
          expect(step).not.toBe('entrega');
          expect(component.currentStepKey()).toBe('entrega');
        });

        it('con el mismo cliente conserva el formulario a la vista, y «Cancelar» libera el cobro', () => {
          editThenClose();
          const before = quickEditForm();
          setOpen(true);

          // La misma instancia: lo que el cajero llevaba escrito sigue ahí.
          expect(quickEditForm()).toBe(before);
          expect(primaryBtn().disabled).toBeTrue();
          expect(component.footerHint()).toBe(CUSTOMER_QUICK_EDIT_PENDING_HINT);

          quickEditForm()!.cancelled.emit();
          fixture.detectChanges();
          expect(quickEditForm()).toBeNull();
          expect(primaryBtn().disabled).toBeFalse();
        });

        it('la edición no reaparece sola: ni con otro cliente ni al volver a poner el mismo', () => {
          editThenClose();
          setCustomer({ ...camila, id: 8, first_name: 'Rosa' });
          setOpen(true);
          expect(quickEditForm()).toBeNull();
          expect(primaryBtn().disabled).toBeFalse();

          setCustomer(camila);
          expect(quickEditForm()).toBeNull();
          expect(primaryBtn().disabled).toBeFalse();
        });
      });
    });

    it('con un cliente por elegir se detiene en Cliente (no salta lo que falta)', () => {
      posSettings.set({ allow_anonymous_sales: false });
      fixture.componentRef.setInput('cartState', checkoutCart(new Date('2026-12-08T12:00:00.000Z'), { customer: null }));
      fixture.detectChanges();
      wireStubs();
      fixture.detectChanges();
      component.entregaPicked.set(true);
      fixture.detectChanges();

      expect(component.currentStepKey()).toBe('cliente');
      expect(sectionState('entrega')).toBe('cs--done');
      expect(sectionState('cobro')).toBe('cs--todo');
    });

    it('un solo clic en el CTA principal cobra una sola vez, sin reintento a los 420 ms (S9)', () => {
      jasmine.clock().install();
      try {
        open({ customer: null });
        const submit = spyOn(payStub(), 'requestSubmit');
        emitCta({ label: 'Cobrar $1000', disabled: false, hint: null, kind: 'pay' });
        payStub().canSubmit.set(true);
        fixture.detectChanges();

        (fixture.nativeElement.querySelector('[data-testid="pos-primary-cta"]') as HTMLButtonElement).click();
        jasmine.clock().tick(1000);

        expect(submit).toHaveBeenCalledTimes(1);
      } finally {
        jasmine.clock().uninstall();
      }
    });

    it('onAmountConfirmed actúa en el mismo toque: sin temporizador que duplique el cobro (S9)', () => {
      jasmine.clock().install();
      try {
        open({ customer: null });
        const submit = spyOn(payStub(), 'requestSubmit');

        component.onAmountConfirmed();
        expect(submit).toHaveBeenCalledTimes(1);
        jasmine.clock().tick(1000);

        expect(submit).toHaveBeenCalledTimes(1);
      } finally {
        jasmine.clock().uninstall();
      }
    });

    describe('reserva (S4, S5)', () => {
      const booking = (over: Record<string, unknown> = {}) => ({
        date: '2026-12-10', start_time: '10:00', end_time: '11:00',
        provider_name: 'Ana', service_location_type: 'home', ...over,
      });
      const withBooking = (over: Record<string, unknown> = {}, itemOver: Record<string, unknown> = {}) =>
        open({
          items: [{ id: 'line-1', product: { id: '7', name: 'Corte de cabello' }, quantity: 1,
            unitPrice: 1000, finalPrice: 1000, totalPrice: 1000, taxAmount: 0, booking: booking(over), ...itemOver }],
        });

      it('detecta la reserva: título «Reservar servicio», chip y fila de solo lectura', () => {
        withBooking();

        expect(component.isReservation()).toBeTrue();
        expect(component.panelTitle()).toBe('Reservar servicio');
        expect(fixture.nativeElement.querySelector('.reservation-chip').textContent).toContain('Reserva · A domicilio');
        const row = fixture.nativeElement.querySelector('.cs--reserva') as HTMLElement;
        expect(row.textContent).toContain('Corte de cabello');
        expect(row.textContent).toContain('10:00–11:00');
        expect(row.textContent).toContain('Ana');
        expect(row.textContent).toContain('A domicilio');
        expect(payStub().reservationContext()).toEqual({ hasBooking: true });
      });

      // Hotfix SCHED_DISABLED: una reserva de servicio no es un pedido programado.
      it('con pedidos programados encendidos, una reserva no ofrece «Programar para más tarde»', () => {
        scheduledMock.enabled.set(true);
        withBooking({ service_location_type: 'shop' });
        fixture.detectChanges();

        expect(component.serviceReservationSale()).toBeTrue();
        expect(fixture.nativeElement.querySelector('.sched-zone')).toBeNull();
      });

      it('una programación que quedó activa se descarta y la reserva vuelve a su carril', () => {
        scheduledMock.enabled.set(true);
        scheduledMock.active.set(true);
        const before = scheduledMock.resetCalls;
        withBooking({ service_location_type: 'shop' });
        fixture.detectChanges();

        expect(scheduledMock.resetCalls).toBeGreaterThan(before);
        expect(scheduledMock.active()).toBeFalse();
        expect(component.scheduledActive()).toBeFalse();
        expect(component.entregaChoice()).toBe('llevar');
        expect(component.primaryCta().label).not.toBe('Programar pedido');
      });

      it('la modalidad la define el servicio: a domicilio → envío, en el local → sin envío', () => {
        withBooking({ service_location_type: 'home' });
        expect(component.entregaChoice()).toBe('enviar');

        withBooking({ service_location_type: 'shop' });
        expect(component.entregaChoice()).toBe('llevar');
        expect(fixture.nativeElement.querySelector('.reservation-chip').textContent).toContain('Reserva · En el local');
      });

      it('el cliente es obligatorio: sin Consumidor final ni Alias', () => {
        posSettings.set({ allow_anonymous_sales: true, allow_alias_sales: true });
        withBooking();

        expect(component.canBeAnonymous()).toBeFalse();
        expect(component.canBeAlias()).toBeFalse();
        expect(component.customerRequired()).toBeTrue();
      });

      it('«Editar reserva» emite la línea para que el POS abra el agendador existente', () => {
        withBooking();
        const emitted: unknown[] = [];
        component.editReservation.subscribe((item) => emitted.push(item));

        (fixture.nativeElement.querySelector('.cs--reserva .cs-edit') as HTMLButtonElement).click();

        expect(emitted.length).toBe(1);
        expect((emitted[0] as { id: string }).id).toBe('line-1');
      });

      // QUI-1255 (revisión r2, H4): «Editar reserva» cierra el checkout.
      it('con la edición del cliente abierta «Editar reserva» queda bloqueado', () => {
        authPermissions.set(['store:customers:update']);
        withBooking();
        component.currentStep.set(component.stepKeys().length - 1);
        fixture.detectChanges();
        const button = fixture.nativeElement.querySelector('.cs--reserva .cs-edit') as HTMLButtonElement;
        expect(button.disabled).toBeFalse();

        component.openCustomerQuickEdit();
        fixture.detectChanges();
        expect(fixture.debugElement.query(By.directive(CustomerQuickEditStub))).not.toBeNull();
        expect(button.disabled).toBeTrue();
      });

      it('el CTA viene del paso de pago («Reservar y cobrar») y «Guardar reserva sin cobro» usa el borrador', () => {
        withBooking();
        component.currentStep.set(component.stepKeys().length - 1);
        emitCta({ label: 'Reservar y cobrar $1000', disabled: false, hint: null, kind: 'reserve' });
        payStub().canSubmit.set(true);
        fixture.detectChanges();
        const draft = spyOn(component, 'onSaveDraft');

        expect(component.primaryCta().label).toBe('Reservar y cobrar $1000');
        const secondary = fixture.nativeElement.querySelector('[data-testid="pos-secondary-cta"]') as HTMLButtonElement;
        expect(secondary.textContent?.trim()).toBe('Guardar reserva sin cobro');
        expect(secondary.disabled).toBeFalse();
        secondary.click();
        expect(draft).toHaveBeenCalledTimes(1);
      });

      it('con anticipo obligatorio, «Guardar reserva sin cobro» se deshabilita y explica por qué', () => {
        withBooking(
          { station_id: 3, station_charge: { mode: 'rental', min_amount: 200 } },
        );
        component.currentStep.set(component.stepKeys().length - 1);
        fixture.detectChanges();

        expect(component.stationDepositMin()).toBe(200);
        // QUI-1283: the summary names the deposit the same way the cart and the agenda do.
        expect(component.stationDepositLegends()).toEqual([
          jasmine.objectContaining({ title: 'Anticipo obligatorio', amount: 200, purpose: 'para reservar' }),
        ]);
        // QUI-1283 (M3): read without opening «Ver resumen» on a phone, and painted once on every screen.
        const frame = window.frameElement as HTMLElement | null;
        const width = frame?.style.width ?? '';
        try {
          for (const size of ['360px', '1280px']) {
            if (frame) frame.style.width = size;
            const legends = fixture.nativeElement.querySelectorAll('app-station-deposit-legend');
            expect(component.summaryExpanded()).toBeFalse();
            expect(legends.length).toBe(1);
            expect(legends[0].checkVisibility()).withContext(size).toBeTrue();
          }
        } finally {
          if (frame) frame.style.width = width;
        }
        expect(fixture.nativeElement.querySelector('.summary-details app-station-deposit-legend')).toBeNull();
        const secondary = component.secondaryCta()!;
        expect(secondary.disabled).toBeTrue();
        expect(secondary.hint).toBe('Este servicio exige anticipo');
        expect(component.footerHint()).toBe('Este servicio exige anticipo');
      });
    });

    describe('mesa: guardar o cobrar (S8)', () => {
      const withTable = (): void => {
        open({ customer: null });
        component.entregaChoice.set('mesa');
        component.currentStep.set(component.stepKeys().length - 1);
        fixture.detectChanges();
      };

      it('Cobro queda como fila opcional y el CTA principal guarda en mesa', () => {
        withTable();
        const draft = spyOn(component, 'onSaveDraft');

        expect(sectionState('cobro')).toBe('cs--optional');
        expect(fixture.nativeElement.querySelector('.cs--optional').textContent).toContain('Opcional · cobrar ahora o después');
        expect(component.primaryCta().label).toBe('Guardar en mesa y enviar a cocina');
        (fixture.nativeElement.querySelector('[data-testid="pos-primary-cta"]') as HTMLButtonElement).click();
        expect(draft).toHaveBeenCalledTimes(1);
      });

      it('orden guardada en edición: tras «Actualizar» se cobra; no ofrece guardar otra vez en la mesa', () => {
        fixture.componentRef.setInput('editingOrderId', 700);
        fixture.componentRef.setInput('tableId', 15);
        withTable();
        emitCta({ label: 'Cobrar $1000', disabled: false, hint: null, kind: 'pay' });

        expect(fixture.debugElement.query(By.directive(EntregaStub)).componentInstance.tableLocked()).toBeTrue();
        expect(component.primaryCta().label).toBe('Cobrar $1000');
        expect(component.secondaryCta()).toBeNull();
        expect(component.showDraftButton()).toBeFalse();

        fixture.componentRef.setInput('tableId', null);
        expect(component.showDraftButton()).toBeTrue();
      });

      it('no cobra contra la cuenta recordada si al elegir la mesa ya no era la suya', () => {
        (integrationMock as any).currentTableSession = () => ({ id: 50, order_id: 900, table_id: 7 });
        withTable();
        const entrega = (component as unknown as { entregaStep: () => EntregaStub }).entregaStep();
        fixture.componentRef.setInput('tableId', 7);
        expect(component.checkoutSessionId()).toBe(50);
        entrega.staleSessionId.set(50);
        expect(component.checkoutTableId()).toBe(7);
        expect(component.checkoutSessionId()).toBeNull();
      });

      it('Enter en el último paso guarda en mesa (el CTA visible), nunca cobra la cuenta', () => {
        withTable();
        const draft = spyOn(component, 'onSaveDraft');
        const charge = spyOn(component, 'onPrimaryConfirm');

        component.onShellKeydown(keyEvent('Enter'));

        expect(draft).toHaveBeenCalledTimes(1);
        expect(charge).not.toHaveBeenCalled();
      });

      it('sin sección abierta el foco queda en el CTA visible «Guardar en mesa»', () => {
        withTable();
        (component as unknown as { focusActiveStep: () => void }).focusActiveStep();
        const active = document.activeElement as HTMLElement | null;
        expect(active?.getAttribute('data-testid') ?? '').toMatch(/^pos-primary-cta/);
      });

      it('«Cobrar ahora» expande Cobro y el CTA pasa a ser el del paso de pago', () => {
        withTable();
        emitCta({ label: 'Cobrar $1000', disabled: false, hint: null, kind: 'pay' });

        const secondary = fixture.nativeElement.querySelector('[data-testid="pos-secondary-cta"]') as HTMLButtonElement;
        expect(secondary.textContent?.trim()).toBe('Cobrar ahora $1000');
        secondary.click();
        fixture.detectChanges();

        expect(sectionState('cobro')).toBe('cs--open');
        expect(component.primaryCta().label).toBe('Cobrar $1000');
        expect(component.secondaryCta()).toBeNull();
      });
    });

    describe('R1 · programar no bloquea ni reemplaza el tipo de pedido', () => {
      it('programar primero deja elegir Para llevar y avanza al Cliente (cliente obligatorio)', () => {
        open({ customer: null });
        component.editSection(0);
        scheduledMock.enabled.set(true);
        scheduledMock.active.set(true);
        scheduledMock.hasSlot.set(true);
        fixture.detectChanges();
        wireStubs();

        // El tipo de pedido sigue visible y no se fuerza a domicilio.
        expect(component.entregaChoice()).toBe('llevar');
        expect(fixture.debugElement.query(By.directive(EntregaStub)).nativeElement.closest('[hidden]')).toBeNull();
        expect(component.stepKeys()).toEqual(['entrega', 'cliente', 'cobro']);

        component.onSectionInteraction('entrega');

        expect(component.currentStepKey()).toBe('cliente');
      });

      it('la fila Pedido contraída muestra el día y la franja programados', () => {
        open({ customer: null });
        component.editSection(0);
        scheduledMock.enabled.set(true);
        scheduledMock.active.set(true);
        scheduledMock.hasSlot.set(true);
        scheduledMock.selectedDay.set({
          date: '2026-12-10',
          slots: [{ start: '08:00', local_start: '08:00', local_end: '09:00' }],
        });
        scheduledMock.selectedStart.set('08:00');
        fixture.detectChanges();
        wireStubs();

        component.onSectionInteraction('entrega');
        fixture.detectChanges();

        const pedido = component.panelSections().find((sec) => sec.key === 'entrega');
        expect(pedido?.state).toBe('done');
        expect(pedido?.summary).toMatch(/^Para llevar · Programado · .*10.* · 08:00–09:00$/);
      });

      it('ADENDA-3 · programado + domicilio: un toque en Pedido con la cotización en curso no pinta error y avanza a Cobro al llegar el costo', () => {
        open({ customer: { id: 99, first_name: 'Ana' } });
        component.editSection(0);
        scheduledMock.enabled.set(true);
        scheduledMock.active.set(true);
        scheduledMock.hasSlot.set(true);
        component.entregaChoice.set('enviar');
        fixture.detectChanges();
        wireStubs();
        fixture.detectChanges();
        expect(component.stepKeys()).toEqual(['entrega', 'cliente', 'cobro']);
        expect(component.currentStepKey()).toBe('entrega');
        const ship = fixture.debugElement.query(By.directive(ShippingStub)).componentInstance as ShippingStub;
        expect(ship.embedded()).toBeTrue();
        const flash = spyOn(ship, 'flashValidation');
        const reveal = spyOn(ship, 'revealMissingDetail');

        component.onShellPointerDown();
        ship.isCalculatingShipping.set(true);
        ship.canConfirm.set(false);
        (ship.selectionMade as unknown as { emit: () => void }).emit();
        fixture.detectChanges();
        expect(component.currentStepKey()).toBe('entrega');
        expect(flash).not.toHaveBeenCalled();
        expect(reveal).not.toHaveBeenCalled();
        expect(scheduledMock.showValidation()).toBeFalse();

        ship.isCalculatingShipping.set(false);
        ship.canConfirm.set(true);
        fixture.detectChanges();
        expect(component.currentStepKey()).toBe('cobro');
        emitCta({ label: 'Cobrar $9000', disabled: false, hint: null, kind: 'pay' });
        expect(component.primaryCta().label).toBe('Programar pedido');
      });

      it('ADENDA-3 · programado + domicilio sin franja: el envío listo no deja salir de Pedido y marca el día/franja', () => {
        open({ customer: { id: 99, first_name: 'Ana' } });
        component.editSection(0);
        scheduledMock.enabled.set(true);
        scheduledMock.active.set(true);
        scheduledMock.hasSlot.set(false);
        component.entregaChoice.set('enviar');
        fixture.detectChanges();
        wireStubs();
        fixture.detectChanges();
        const ship = fixture.debugElement.query(By.directive(ShippingStub)).componentInstance as ShippingStub;
        const reveal = spyOn(ship, 'revealMissingDetail');

        (ship.selectionMade as unknown as { emit: () => void }).emit();
        fixture.detectChanges();
        expect(component.currentStepKey()).toBe('entrega');
        expect(scheduledMock.showValidation()).toBeTrue();
        expect(reveal).not.toHaveBeenCalled();

        // Enter tampoco salta el día/franja que falta.
        component.goToStep(2);
        expect(component.currentStepKey()).toBe('entrega');

        scheduledMock.hasSlot.set(true);
        fixture.detectChanges();
        component.onSectionInteraction('entrega');
        expect(component.currentStepKey()).toBe('cobro');
      });

      it('ADENDA-3 · programado + domicilio sin cliente ni franja: Pedido marca el día/franja (el cliente se elige en Cliente)', () => {
        open({ customer: null });
        component.editSection(0);
        scheduledMock.enabled.set(true);
        scheduledMock.active.set(true);
        scheduledMock.hasSlot.set(false);
        component.entregaChoice.set('enviar');
        fixture.detectChanges();
        wireStubs();
        fixture.detectChanges();

        component.onSectionInteraction('entrega');
        fixture.detectChanges();
        expect(component.currentStepKey()).toBe('entrega');
        expect(scheduledMock.showValidation()).toBeTrue();
        // AJUSTE 2: el cliente se elige en «Cliente», no en un buscador de Pedido.
        expect(fixture.nativeElement.querySelector('[data-testid="pedido-delivery"] app-pos-customer-selector')).toBeNull();
        // Programado: sin alias (siempre con cliente registrado).
        expect(component.canBeAlias()).toBeFalse();
      });

      it('ADENDA-3 · la fila Pedido de un domicilio programado muestra método, cliente, envío y día/franja; el Resumen también', () => {
        open({ customer: { id: 99, first_name: 'Ana' } });
        component.editSection(0);
        scheduledMock.enabled.set(true);
        scheduledMock.active.set(true);
        scheduledMock.hasSlot.set(true);
        scheduledMock.selectedDay.set({
          date: '2026-12-10',
          slots: [{ start: '08:00', local_start: '08:00', local_end: '09:00' }],
        });
        scheduledMock.selectedStart.set('08:00');
        component.entregaChoice.set('enviar');
        fixture.detectChanges();
        wireStubs();
        fixture.detectChanges();
        const ship = fixture.debugElement.query(By.directive(ShippingStub)).componentInstance as ShippingStub;
        ship.shippingCost.set(8000);
        component.onSectionInteraction('entrega');
        fixture.detectChanges();

        const pedido = component.panelSections().find((sec) => sec.key === 'entrega');
        expect(pedido?.state).toBe('done');
        expect(pedido?.summary).toContain('Domicilio propio');
        expect(pedido?.summary).toContain('envío');
        expect(pedido?.summary).toMatch(/Programado · .*10.* · 08:00–09:00$/);
        const row = fixture.nativeElement.querySelector('[data-testid="summary-scheduled"]') as HTMLElement;
        expect(row.textContent).toContain('Entrega programada');
        expect(row.textContent).toContain('08:00–09:00');
      });

      it('ADENDA-3 · programado + «Recoger en tienda»: sin dirección, Pedido se completa con cliente y franja y va a Cobro', () => {
        open({ customer: { id: 99, first_name: 'Ana' } });
        component.editSection(0);
        scheduledMock.enabled.set(true);
        scheduledMock.active.set(true);
        scheduledMock.hasSlot.set(true);
        component.entregaChoice.set('enviar');
        fixture.detectChanges();
        wireStubs();
        fixture.detectChanges();
        const ship = fixture.debugElement.query(By.directive(ShippingStub)).componentInstance as ShippingStub;
        ship.selectedShippingMethod.set({ id: 9, name: 'Recoger en tienda', type: 'pickup' });
        ship.requiresAddress.set(false);
        ship.detailsComplete = false; // una recogida no pide dirección
        fixture.detectChanges();
        expect(component.showPedidoDeliveryDetails()).toBeFalse();

        (ship.selectionMade as unknown as { emit: () => void }).emit();
        expect(component.stepKeys()).toEqual(['entrega', 'cliente', 'cobro']);
        expect(component.currentStepKey()).toBe('cobro');
      });

      it('ADENDA-3 · programado + domicilio con cotización fallida: aviso en Cobro, cobro bloqueado; precio a mano lo libera', () => {
        open({ customer: { id: 99, first_name: 'Ana' } });
        component.editSection(0);
        scheduledMock.enabled.set(true);
        scheduledMock.active.set(true);
        scheduledMock.hasSlot.set(true);
        component.entregaChoice.set('enviar');
        fixture.detectChanges();
        wireStubs();
        fixture.detectChanges();
        const ship = fixture.debugElement.query(By.directive(ShippingStub)).componentInstance as ShippingStub;
        ship.shippingRateId.set(null);
        ship.quoteFailure.set('no_rate');
        fixture.detectChanges();
        (ship.selectionMade as unknown as { emit: () => void }).emit();
        fixture.detectChanges();

        expect(component.currentStepKey()).toBe('cobro');
        expect(component.showShippingNotice()).toBeTrue();
        expect(component.shippingBlocksCharge()).toBeTrue();
        expect(component.shippingStatusText()).toBe('Por definir');

        component.onNoticeManualPrice();
        component.onNoticeManualAmount(7000);
        fixture.detectChanges();
        expect(component.shippingBlocksCharge()).toBeFalse();
        expect(component.shippingCost()).toBe(7000);
        expect(component.freeShipping()).toBeFalse();
      });

      it('programar primero y luego Domicilio no agrega paso Envío; sin cliente, el clic pasa a Cliente (AJUSTE 2)', () => {
        open({ customer: null });
        component.editSection(0);
        scheduledMock.enabled.set(true);
        scheduledMock.active.set(true);
        scheduledMock.hasSlot.set(true);
        component.entregaChoice.set('enviar');
        fixture.detectChanges();
        wireStubs();

        expect(component.stepKeys()).toEqual(['entrega', 'cliente', 'cobro']);
        component.onSectionInteraction('entrega');
        expect(component.currentStepKey()).toBe('cliente');
      });

      it('elegir el tipo sin día ni franja se queda en Pedido y muestra lo que falta', () => {
        open({ customer: null });
        component.editSection(0);
        scheduledMock.enabled.set(true);
        scheduledMock.active.set(true);
        fixture.detectChanges();

        component.onSectionInteraction('entrega');

        expect(component.currentStepKey()).toBe('entrega');
        expect(scheduledMock.showValidation()).toBeTrue();
      });

      it('programar después de elegir el tipo no fuerza auto-avance', () => {
        open({ customer: null });
        component.editSection(0);
        scheduledMock.enabled.set(true);
        scheduledMock.active.set(true);
        scheduledMock.hasSlot.set(true);
        fixture.detectChanges();

        expect(component.currentStepKey()).toBe('entrega');
      });

      it('mientras se programa no se ofrece Mesa', () => {
        open({ customer: null });
        scheduledMock.enabled.set(true);
        scheduledMock.active.set(true);
        fixture.detectChanges();
        const entrega = fixture.debugElement.query(By.directive(EntregaStub)).componentInstance as EntregaStub;
        expect(entrega.allowTable()).toBeFalse();
      });

      it('«Quitar» solo apaga la programación: el tipo de pedido elegido se queda', () => {
        open({ customer: null });
        component.entregaChoice.set('enviar');
        scheduledMock.active.set(true);
        fixture.detectChanges();

        scheduledMock.reset();
        fixture.detectChanges();

        expect(component.entregaChoice()).toBe('enviar');
      });

      // E2E D2 — invariante: quitar la programación devuelve la venta a una
      // venta normal; «Para llevar» con consumidor final vuelve a pasar a Cobro.
      it('«Quitar» la programación vuelve a la venta anónima de antes (Para llevar llega a Cobro)', () => {
        open({ customer: null });
        expect(component.saleMode()).toBe('anonymous');
        scheduledMock.active.set(true);
        fixture.detectChanges();
        expect(component.saleMode()).toBe('customer');

        scheduledMock.reset();
        fixture.detectChanges();
        expect(component.saleMode()).toBe('anonymous');
        component.editSection(0);
        fixture.detectChanges();
        component.onSectionInteraction('entrega');
        expect(component.currentStepKey()).toBe('cobro');
      });

      // P1-B r2 — invariante: la venta con alias vuelve con su alias y su modo.
      it('«Quitar» la programación devuelve la venta con alias y el alias escrito', () => {
        open({ customer: null });
        component.onSelectSaleMode('alias');
        component.customerAlias.set('Mesa 5');
        fixture.detectChanges();
        expect(component.saleMode()).toBe('alias');

        scheduledMock.active.set(true);
        fixture.detectChanges();
        expect(component.saleMode()).toBe('customer');
        expect(component.customerAlias()).toBe('');

        scheduledMock.reset();
        fixture.detectChanges();
        expect(component.saleMode()).toBe('alias');
        expect(component.customerAlias()).toBe('Mesa 5');
      });

      it('«Quitar» con un cliente ya elegido conserva ese cliente', () => {
        open({ customer: null });
        scheduledMock.active.set(true);
        fixture.detectChanges();
        fixture.componentRef.setInput('cartState', checkoutCart(new Date('2026-12-08T12:00:00.000Z'),
          { customer: { id: 99, first_name: 'Ana' } }));
        fixture.detectChanges();

        scheduledMock.reset();
        fixture.detectChanges();
        expect(component.saleMode()).toBe('customer');
      });

      it('la zona «Programar para más tarde» aparece en Pedido solo para llevar o domicilio', () => {
        open({ customer: null });
        scheduledMock.enabled.set(true);
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('.sched-zone')).not.toBeNull();

        component.entregaChoice.set('mesa');
        fixture.detectChanges();
        expect(fixture.nativeElement.querySelector('.sched-zone')).toBeNull();
      });
    });

    describe('R7/R8 · venta rápida con tres Enter', () => {
      const readyQuickSale = (cart: Record<string, unknown> = { customer: null }): void => {
        open(cart);
        payStub().selectedMethodType.set('cash');
        payStub().selectedMethodName.set('Efectivo');
        payStub().canSubmit.set(true);
        emitCta({ label: 'Cobrar $1000', disabled: false, hint: null, kind: 'pay' });
      };
      const press = (key = 'Enter', init: Partial<KeyboardEvent> = {}): void => {
        component.onShellKeydown({ ...keyEvent(key), ...init } as KeyboardEvent);
        fixture.detectChanges();
      };

      it('abre con todo por defecto (para llevar, consumidor final, efectivo) directo en Cobro', () => {
        readyQuickSale();
        expect(component.entregaChoice()).toBe('llevar');
        expect(component.isAnonymousSale()).toBeTrue();
        expect(component.currentStepKey()).toBe('cobro');
        expect(component.quickSaleEligible()).toBeTrue();
      });

      it('Enter 2 acepta los valores por defecto y muestra qué se cobrará; Enter 3 cobra una sola vez', () => {
        readyQuickSale();
        const charge = spyOn(component, 'onPrimaryConfirm');

        press();
        expect(charge).not.toHaveBeenCalled();
        expect(component.footerHint()).toBe('Para llevar · Consumidor final · Efectivo $1000. Pulsa Enter para cobrar.');
        expect(fixture.nativeElement.querySelector('.footer-hint')?.textContent).toContain('Pulsa Enter para cobrar');

        press();
        expect(charge).toHaveBeenCalledTimes(1);
        expect(component.quickSaleArmed()).toBeFalse();
      });

      it('Enter 2 antes de que carguen los métodos de pago arma sin error; Enter 3 cobra cuando ya está listo', () => {
        open({ customer: null });
        payStub().awaitingDefaultMethod.set(true); // Efectivo aún no preseleccionado
        emitCta({ label: 'Cobrar $1000', disabled: true, hint: null, kind: 'pay' });
        const charge = spyOn(component, 'onPrimaryConfirm');
        const flash = spyOn(payStub(), 'flashValidation');

        press(); // Enter 2: los métodos siguen cargando
        expect(component.quickSaleArmed()).toBeTrue();
        expect(component.footerHint()).toBe('Cargando métodos de pago…');
        expect(flash).not.toHaveBeenCalled();

        press(); // Enter 3 llega aún antes: no cobra ni marca error
        expect(charge).not.toHaveBeenCalled();
        expect(flash).not.toHaveBeenCalled();
        expect(component.quickSaleArmed()).toBeTrue();

        // Llegan los métodos: Efectivo preseleccionado y «Cobrar» habilitado.
        payStub().awaitingDefaultMethod.set(false);
        payStub().selectedMethodType.set('cash');
        payStub().selectedMethodName.set('Efectivo');
        emitCta({ label: 'Cobrar $1000', disabled: false, hint: null, kind: 'pay' });
        fixture.detectChanges();
        expect(component.footerHint()).toContain('Pulsa Enter para cobrar');

        press();
        expect(charge).toHaveBeenCalledTimes(1);
        expect(flash).not.toHaveBeenCalled();
      });

      it('si al cargar no queda Efectivo, el Enter armado vuelve al flujo normal (no cobra en silencio)', () => {
        open({ customer: null });
        payStub().awaitingDefaultMethod.set(true);
        const charge = spyOn(component, 'onPrimaryConfirm');
        press();
        expect(component.quickSaleArmed()).toBeTrue();

        payStub().awaitingDefaultMethod.set(false);
        payStub().selectedMethodType.set('bank_transfer');
        emitCta({ label: 'Cobrar $1000', disabled: false, hint: null, kind: 'pay' });
        fixture.detectChanges();
        expect(component.quickSaleEligible()).toBeFalse();
        expect(component.footerHint()).not.toContain('Pulsa Enter para cobrar');

        press(); // Enter normal: cobra el CTA visible, como antes de la rama
        expect(component.quickSaleArmed()).toBeFalse();
        expect(charge).toHaveBeenCalledTimes(1);
      });

      it('nunca se prepara en un contexto que no es la venta por defecto (mesa, programado, cliente)', () => {
        open({ customer: { id: 9, first_name: 'Ana' } });
        component.saleMode.set('customer');
        payStub().awaitingDefaultMethod.set(true);
        fixture.detectChanges();
        expect(component.quickSalePreparing()).toBeFalse();
      });

      it('sin ventana de tiempo: un cajero lento también cobra con el tercer Enter', () => {
        readyQuickSale();
        const charge = spyOn(component, 'onPrimaryConfirm');
        jasmine.clock().install();
        try {
          press();
          jasmine.clock().tick(5000);
          press();
        } finally {
          jasmine.clock().uninstall();
        }
        expect(charge).toHaveBeenCalledTimes(1);
      });

      it('un Enter sostenido (repeat) no cobra ni arma, y otra tecla o un toque desarman', () => {
        readyQuickSale();
        const charge = spyOn(component, 'onPrimaryConfirm');

        press('Enter', { repeat: true });
        expect(component.quickSaleArmed()).toBeFalse();
        press();
        press('Enter', { repeat: true });
        expect(charge).not.toHaveBeenCalled();

        press('a');
        expect(component.quickSaleArmed()).toBeFalse();
        press();
        component.onShellPointerDown();
        expect(component.quickSaleArmed()).toBeFalse();
        expect(charge).not.toHaveBeenCalled();
      });

      it('mientras procesa, más Enter no crean otra venta', () => {
        readyQuickSale();
        press();
        const pay = payStub();
        const submit = spyOn(pay, 'triggerSubmit').and.callThrough();
        press();
        expect(submit).toHaveBeenCalledTimes(1);

        component.submittingDraft.set(true); // footerProcessing() = true
        press();
        press();
        expect(submit).toHaveBeenCalledTimes(1);
      });

      it('una flecha nunca arma ni cobra la venta rápida (solo Enter)', () => {
        readyQuickSale();
        const charge = spyOn(component, 'onPrimaryConfirm');
        press('ArrowRight');
        press('ArrowRight');
        expect(component.quickSaleArmed()).toBeFalse();
        expect(charge).not.toHaveBeenCalled();

        // Una flecha tras el Enter 2 desarma: el siguiente Enter vuelve a armar.
        press();
        press('ArrowRight');
        expect(component.quickSaleArmed()).toBeFalse();
        press();
        expect(charge).not.toHaveBeenCalled();
        expect(component.quickSaleArmed()).toBeTrue();
      });

      it('con multipago no califica: el aviso de «Efectivo» y el cobro rápido no aplican', () => {
        readyQuickSale();
        payStub().multiEnabled.set(true);
        fixture.detectChanges();
        expect(component.quickSaleEligible()).toBeFalse();
        expect(component.quickSaleHint()).toBeNull();
      });

      it('Enter en un campo de texto no arma la venta rápida ni salta validaciones', () => {
        readyQuickSale();
        const charge = spyOn(component, 'onPrimaryConfirm');
        const input = { tagName: 'INPUT', closest: () => null, isContentEditable: false };

        const flash = spyOn(payStub(), 'flashValidation');

        // Enter en un campo no arma el atajo: es el envío normal, con su validación.
        component.onShellKeydown(keyEvent('Enter', input));
        expect(component.quickSaleArmed()).toBeFalse();
        expect(charge).toHaveBeenCalledTimes(1);

        // Si falta un dato, el Enter del campo muestra qué falta y no cobra.
        payStub().canSubmit.set(false);
        fixture.detectChanges();
        component.onShellKeydown(keyEvent('Enter', input));
        expect(flash).toHaveBeenCalled();
        expect(charge).toHaveBeenCalledTimes(1);
        expect(component.quickSaleArmed()).toBeFalse();
      });

      it('con el foco perdido en body la tecla sigue llegando al panel; fuera del panel no', () => {
        readyQuickSale();
        const charge = spyOn(component, 'onPrimaryConfirm');

        component.onShellKeydown(new KeyboardEvent('keydown', { key: 'Enter' }));
        const outside = document.createElement('button');
        document.body.appendChild(outside);
        try {
          outside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        } finally {
          outside.remove();
        }
        expect(component.quickSaleArmed()).toBeTrue();
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        expect(charge).toHaveBeenCalledTimes(1);
      });

      it('con otro modal encima del cobro, un Enter con el foco en body no arma ni cobra', () => {
        readyQuickSale();
        const charge = spyOn(component, 'onPrimaryConfirm');
        const above = document.createElement('div');
        above.setAttribute('data-vendix-modal-wrapper', '');
        document.body.appendChild(above);
        try {
          document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        } finally {
          above.remove();
        }
        expect(component.quickSaleArmed()).toBeFalse();
        expect(charge).not.toHaveBeenCalled();
      });

      it('nunca es elegible con reserva, mesa, crédito, pedido programado o un dato pendiente', () => {
        readyQuickSale();
        expect(component.quickSaleEligible()).toBeTrue();

        component.entregaChoice.set('mesa');
        fixture.detectChanges();
        expect(component.quickSaleEligible()).toBeFalse();
        component.entregaChoice.set('llevar');

        payStub().mode.set('credito');
        expect(component.quickSaleEligible()).toBeFalse();
        payStub().mode.set('contado');

        scheduledMock.active.set(true);
        fixture.detectChanges();
        expect(component.quickSaleEligible()).toBeFalse();
        scheduledMock.active.set(false);
        component.entregaChoice.set('llevar');
        component.toggleAnonymousSale(true); // scheduling forced a registered customer
        fixture.detectChanges();
        expect(component.quickSaleEligible()).toBeTrue();

        payStub().tipAmount.set(500);
        expect(component.quickSaleEligible()).toBeFalse();
        payStub().tipAmount.set(0);

        emitCta({ label: 'Crear orden abonada', disabled: false, hint: null, kind: 'partial' });
        expect(component.quickSaleEligible()).toBeFalse();
      });

      it('con una reserva en el carrito no es elegible', () => {
        readyQuickSale({
          customer: { id: 99, first_name: 'Cliente' },
          items: [{ id: 'l1', product: { id: '7', name: 'Servicio' }, quantity: 1, unitPrice: 1000,
            finalPrice: 1000, totalPrice: 1000, taxAmount: 0,
            booking: { date: '2026-12-10', start_time: '10:00', end_time: '11:00' } }],
        });
        expect(component.quickSaleEligible()).toBeFalse();
      });

      it('rafael-bugs: un Enter sin opción elegida no elige por el cajero (se queda en Pedido)', () => {
        fixture.componentRef.setInput('cartState', checkoutCart(new Date('2026-12-08T12:00:00.000Z'), { customer: null }));
        fixture.detectChanges();
        wireStubs();
        expect(component.currentStepKey()).toBe('entrega');

        component.onShellKeydown(keyEvent('Enter'));

        expect(component.currentStepKey()).toBe('entrega');
        expect(component.entregaPicked()).toBeFalse();
      });
    });

    describe('R2/R3 · avanza solo al completar el paso con un clic', () => {
      const shipStub = (): ShippingStub =>
        fixture.debugElement.query(By.directive(ShippingStub)).componentInstance as ShippingStub;
      const openOnPedido = (cart: Record<string, unknown> = { customer: null }): void => {
        open(cart);
        component.editSection(0);
        fixture.detectChanges();
      };

      it('R2: Para llevar pasa de inmediato a la siguiente sección pendiente (Cobro)', () => {
        openOnPedido();
        component.onSectionInteraction('entrega');
        expect(component.currentStepKey()).toBe('cobro');
      });

      it('AJUSTE 2: Domicilio sin cliente cierra Pedido con el mismo clic y pasa a Cliente', () => {
        openOnPedido();
        component.entregaChoice.set('enviar');
        fixture.detectChanges();
        wireStubs();
        component.onSectionInteraction('entrega');
        fixture.detectChanges();
        expect(component.currentStepKey()).toBe('cliente');
      });

      it('AJUSTE 2: el cliente del domicilio elegido en Cliente vuelve a Pedido por la dirección y sigue a Cobro', () => {
        openOnPedido();
        component.entregaChoice.set('enviar');
        fixture.detectChanges();
        wireStubs();
        fixture.detectChanges();
        const ship = shipStub();
        ship.detailsComplete = false;
        component.onSectionInteraction('entrega');
        fixture.detectChanges();
        expect(component.currentStepKey()).toBe('cliente');

        const ana = { id: 99, first_name: 'Ana' } as unknown as PosCustomer;
        component.onSelectCustomerAndAdvance(ana);
        fixture.detectChanges();
        // El cliente aún no llegó al carrito: «Pedido» espera, no se salta.
        expect(component.currentStepKey()).toBe('entrega');
        fixture.componentRef.setInput('cartState', checkoutCart(new Date('2026-12-08T12:00:00.000Z'), { customer: ana }));
        fixture.detectChanges();
        // Falta la dirección: el formulario queda en «Pedido».
        expect(component.currentStepKey()).toBe('entrega');

        ship.detailsComplete = true;
        fixture.detectChanges();
        expect(component.currentStepKey()).toBe('cobro');
      });

      it('R2: con el cliente ya en el carrito, el clic del método completa Pedido y va a Cobro', () => {
        open({ customer: { id: 99, first_name: 'Ana' } });
        component.editSection(0);
        component.entregaChoice.set('enviar');
        fixture.detectChanges();
        wireStubs();
        fixture.detectChanges();
        (shipStub().selectionMade as unknown as { emit: () => void }).emit();
        expect(component.currentStepKey()).toBe('cobro');
      });

      it('R2: Mesa sin mesa elegida se queda esperando', () => {
        restaurantMode.set(true);
        openOnPedido();
        component.entregaChoice.set('mesa');
        (component as unknown as { entregaStep: () => EntregaStub }).entregaStep().needsTableFlag = true;
        fixture.detectChanges();
        component.onSectionInteraction('entrega');
        expect(component.currentStepKey()).toBe('entrega');
      });

      it('R3: en domicilio, método + dirección completos avanzan; si falta algo se queda en Pedido', () => {
        open({ customer: { id: 99, first_name: 'Ana' } });
        component.editSection(0);
        component.entregaChoice.set('enviar');
        fixture.detectChanges();
        wireStubs();
        fixture.detectChanges();
        const ship = shipStub();
        const emitTap = () => (ship.selectionMade as unknown as { emit: () => void }).emit();

        ship.detailsComplete = false;
        emitTap();
        expect(component.currentStepKey()).toBe('entrega');

        ship.detailsComplete = true;
        emitTap();
        expect(component.currentStepKey()).toBe('cobro');
      });

      it('R3: con el costo ya cotizado, el clic que completa Cliente sigue hasta Cobro', () => {
        open({ customer: { id: 99, first_name: 'Ana' } });
        component.entregaChoice.set('enviar');
        fixture.detectChanges();
        wireStubs();
        component.goToStep(1);
        fixture.detectChanges();

        (shipStub().selectionMade as unknown as { emit: () => void }).emit();

        expect(component.currentStepKey()).toBe('cobro');
      });

      it('R3: clic en «Consumidor final» avanza; con flechas solo selecciona', () => {
        open({ customer: null });
        component.toggleAnonymousSale(false);
        component.editSection(1);
        fixture.detectChanges();

        component.onSaleTypeKeydown(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
        expect(component.isAnonymousSale()).toBeTrue();
        expect(component.currentStepKey()).toBe('cliente');

        component.toggleAnonymousSale(false);
        component.onSelectSaleMode('anonymous');
        expect(component.currentStepKey()).toBe('cobro');
      });

      it('doble clic: el segundo clic no cae en la sección recién abierta', () => {
        let now = 10_000;
        spyOn(performance, 'now').and.callFake(() => now);
        openOnPedido();
        component.onShellPointerDown(); // the tap that chose «Para llevar»
        component.onSectionInteraction('entrega');
        fixture.detectChanges();
        expect(component.currentStepKey()).toBe('cobro');

        const panel = fixture.nativeElement.querySelector(
          'section.cs[data-section="cobro"] .step-panel',
        ) as HTMLElement;
        const option = document.createElement('button');
        const picked = jasmine.createSpy('picked');
        option.addEventListener('click', picked);
        panel.appendChild(option);

        now += 120; // second click of the double click
        option.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
        expect(picked).not.toHaveBeenCalled();

        // A keyboard-synthesized click is always deliberate.
        option.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
        expect(picked).toHaveBeenCalledTimes(1);

        now += 600; // a later, deliberate click
        option.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
        expect(picked).toHaveBeenCalledTimes(2);
        option.remove();
      });

      it('un toque nuevo y rápido justo después del auto-avance no se pierde (no es la cola de un doble clic)', () => {
        let now = 10_000;
        spyOn(performance, 'now').and.callFake(() => now);
        openOnPedido();
        component.onShellPointerDown(); // tap on «Para llevar»
        component.onSectionInteraction('entrega');
        fixture.detectChanges();
        expect(component.currentStepKey()).toBe('cobro');

        const panel = fixture.nativeElement.querySelector(
          'section.cs[data-section="cobro"] .step-panel',
        ) as HTMLElement;
        const method = document.createElement('button');
        const picked = jasmine.createSpy('picked');
        method.addEventListener('click', picked);
        panel.appendChild(method);

        now += 150; // a separate single tap on «Tarjeta», inside the window
        method.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
        expect(picked).toHaveBeenCalledTimes(1);
        method.remove();
      });

      it('doble clic en «Para llevar» no salta dos pasos', () => {
        openOnPedido({ customer: null });
        component.toggleAnonymousSale(false); // Cliente queda pendiente
        fixture.detectChanges();
        component.onSectionInteraction('entrega');
        component.onSectionInteraction('entrega');
        expect(component.currentStepKey()).toBe('cliente');
      });

      describe('R3: elegir el cliente de un domicilio', () => {
        // pos-envio-flujo — el buscador del domicilio vive en «Pedido».
        const onClienteForDelivery = (): ShippingStub => {
          open({ customer: null });
          component.editSection(0);
          component.entregaChoice.set('enviar');
          fixture.detectChanges();
          wireStubs();
          component.toggleAnonymousSale(false);
          fixture.detectChanges();
          return shipStub();
        };
        const pickCustomer = (): void => {
          const ana = { id: 99, first_name: 'Ana' } as unknown as PosCustomer;
          component.onSelectCustomerAndAdvance(ana);
          fixture.componentRef.setInput('cartState', checkoutCart(new Date('2026-12-08T12:00:00.000Z'), { customer: ana }));
          fixture.detectChanges();
        };

        it('con método y dirección guardada ya listos avanza sin otro clic', () => {
          onClienteForDelivery();
          pickCustomer();
          expect(component.currentStepKey()).toBe('cobro');
        });

        it('si la dirección y el costo llegan después, avanza cuando quedan listos', () => {
          const ship = onClienteForDelivery();
          ship.detailsComplete = false;
          pickCustomer();
          expect(component.currentStepKey()).toBe('entrega');

          ship.detailsComplete = true;
          fixture.detectChanges();
          expect(component.currentStepKey()).toBe('cobro');
        });

        it('si el cajero ya hizo otra cosa (toque o tecla), no avanza solo', () => {
          const ship = onClienteForDelivery();
          ship.detailsComplete = false;
          pickCustomer();
          component.onShellPointerDown();

          ship.detailsComplete = true;
          fixture.detectChanges();
          expect(component.currentStepKey()).toBe('entrega');
        });
      });

      it('R3: un toque que deja el domicilio incompleto señala qué falta', () => {
        open({ customer: { id: 99, first_name: 'Ana' } });
        component.editSection(0);
        component.entregaChoice.set('enviar');
        fixture.detectChanges();
        wireStubs();
        fixture.detectChanges();
        const ship = shipStub();
        const errors = spyOn(ship, 'validateDetailsForCliente').and.returnValue(false);
        const reveal = spyOn(ship, 'revealMissingDetail');
        ship.detailsComplete = false;

        (ship.selectionMade as unknown as { emit: () => void }).emit();

        expect(component.currentStepKey()).toBe('entrega');
        expect(reveal).toHaveBeenCalledTimes(1);
        // The tap points at the missing part; red errors wait for «Continuar».
        expect(errors).not.toHaveBeenCalled();
      });

      describe('ADENDA 6 · Enter consistente en cada paso', () => {
        const enter = (target?: unknown): void => component.onShellKeydown(keyEvent('Enter', target));
        const inside = (tagName: string, selector: string | null = null) => ({
          tagName,
          isContentEditable: false,
          closest: (sel: string) => (selector && sel === selector ? {} : null),
        });
        const openDelivery = (cart: Record<string, unknown>): ShippingStub => {
          open(cart);
          component.editSection(0);
          component.entregaChoice.set('enviar');
          fixture.detectChanges();
          wireStubs();
          fixture.detectChanges();
          return shipStub();
        };

        it('(a) Pedido · Para llevar: Enter avanza a la siguiente sección pendiente', () => {
          openOnPedido();
          enter();
          expect(component.currentStepKey()).toBe('cobro');
        });

        it('(b) Pedido · Mesa sin mesa: Enter no avanza y abre el selector de mesa', () => {
          restaurantMode.set(true);
          openOnPedido();
          component.entregaChoice.set('mesa');
          const entrega = (component as unknown as { entregaStep: () => EntregaStub }).entregaStep();
          entrega.needsTableFlag = true;
          fixture.detectChanges();
          enter();
          expect(component.currentStepKey()).toBe('entrega');
          expect(entrega.openTablePicker()).toBeTrue();
        });

        it('(a) Pedido · Domicilio con cliente y dirección: Enter avanza a Cobro', () => {
          openDelivery({ customer: { id: 99, first_name: 'Ana' } });
          enter();
          expect(component.currentStepKey()).toBe('cobro');
        });

        it('(a) Pedido · Domicilio sin cliente: Enter pasa a Cliente, donde se elige a quién (AJUSTE 2)', () => {
          openDelivery({ customer: null });
          component.toggleAnonymousSale(false);
          fixture.detectChanges();
          enter();
          expect(component.currentStepKey()).toBe('cliente');
        });

        it('(b) Pedido · Domicilio con la dirección incompleta: Enter no avanza y abre la dirección', () => {
          const ship = openDelivery({ customer: { id: 99, first_name: 'Ana' } });
          ship.detailsComplete = false;
          const validate = spyOn(ship, 'validateDetailsForCliente').and.returnValue(false);
          enter();
          expect(component.currentStepKey()).toBe('entrega');
          expect(validate).toHaveBeenCalledTimes(1);
          expect(component.showPedidoDeliveryDetails()).toBeTrue();
        });

        it('(a) Pedido · Domicilio con la cotización en curso: Enter espera y avanza al llegar', () => {
          const ship = openDelivery({ customer: { id: 99, first_name: 'Ana' } });
          ship.isCalculatingShipping.set(true);
          enter();
          fixture.detectChanges();
          expect(component.currentStepKey()).toBe('entrega');
          ship.isCalculatingShipping.set(false);
          fixture.detectChanges();
          expect(component.currentStepKey()).toBe('cobro');
        });

        it('(a) Cliente · Consumidor final: Enter avanza a Cobro', () => {
          open({ customer: null });
          component.editSection(1);
          fixture.detectChanges();
          enter();
          expect(component.currentStepKey()).toBe('cobro');
        });

        it('(b) Cliente · sin elegir cliente: Enter no avanza y pide resolverlo en el buscador', () => {
          open({ customer: null });
          component.toggleAnonymousSale(false);
          component.editSection(1);
          component.goToClienteSubStep(1);
          fixture.detectChanges();
          const selector = TestBed.runInInjectionContext(() => new CustomerSelectorStub());
          const resolve = spyOn(selector, 'resolveIfNeeded').and.returnValue(of(false));
          bindSlot('customerSelector', selector);
          enter();
          expect(component.currentStepKey()).toBe('cliente');
          expect(resolve).toHaveBeenCalledTimes(1); // el buscador marca lo que falta
        });

        it('(b) Cobro · envío sin calcular: Enter no cobra y resalta el aviso', () => {
          const ship = openDelivery({ customer: { id: 99, first_name: 'Ana' } });
          ship.shippingRateId.set(null);
          ship.quoteFailure.set('error');
          enter();
          fixture.detectChanges();
          expect(component.currentStepKey()).toBe('cobro');
          const charge = spyOn(component, 'onPrimaryConfirm');
          enter();
          expect(charge).not.toHaveBeenCalled();
          expect(component.shippingNoticeFlash()).toBeTrue();
        });

        it('Enter en un textarea no avanza', () => {
          openOnPedido();
          enter(inside('TEXTAREA'));
          expect(component.currentStepKey()).toBe('entrega');
        });

        it('Enter en el buscador de cliente nunca salta el paso', () => {
          openDelivery({ customer: null });
          component.toggleAnonymousSale(false);
          fixture.detectChanges();
          enter(inside('INPUT', 'app-pos-customer-selector app-inputsearch'));
          expect(component.currentStepKey()).toBe('entrega');
          expect(component.showCustomerError()).toBeFalse();
        });
      });

      describe('cotización asíncrona del envío (domicilio inmediato)', () => {
        const onClienteWithDelivery = (): ShippingStub => {
          open({ customer: { id: 99, first_name: 'Ana' } });
          component.editSection(0);
          component.entregaChoice.set('enviar');
          fixture.detectChanges();
          wireStubs();
          fixture.detectChanges();
          return shipStub();
        };
        /** The tap relaunches the quote synchronously, as the real step does. */
        const tapRelaunchingQuote = (ship: ShippingStub): void => {
          component.onShellPointerDown();
          ship.isCalculatingShipping.set(true);
          ship.canConfirm.set(false);
          (ship.selectionMade as unknown as { emit: () => void }).emit();
        };
        const quoteArrives = (ship: ShippingStub, ok = true): void => {
          ship.isCalculatingShipping.set(false);
          ship.canConfirm.set(ok);
          fixture.detectChanges();
        };

        it('método/dirección con la cotización en curso: espera en Pedido y sigue a Cobro al llegar el costo', () => {
          const ship = onClienteWithDelivery();
          const flash = spyOn(ship, 'flashValidation');

          tapRelaunchingQuote(ship);
          fixture.detectChanges();
          expect(component.currentStepKey()).toBe('entrega');
          expect(component.shippingStatusText()).toBe('Calculando…');

          quoteArrives(ship);
          expect(component.currentStepKey()).toBe('cobro');
          expect(flash).not.toHaveBeenCalled();
        });

        it('si la cotización falla, igual pasa a Cobro, donde el aviso bloquea el cobro hasta resolverla', () => {
          const ship = onClienteWithDelivery();
          tapRelaunchingQuote(ship);
          fixture.detectChanges();

          ship.shippingRateId.set(null);
          ship.quoteFailure.set('no_rate');
          quoteArrives(ship, false);
          expect(component.currentStepKey()).toBe('cobro');
          expect(component.showShippingNotice()).toBeTrue();
          expect(component.shippingBlocksCharge()).toBeTrue();
          expect(component.shippingStatusText()).toBe('Por definir');
        });

        it('Rafael 15:56 · calculando: indicador «Calculando envío…», sin aviso de error y cobro en espera', () => {
          const ship = onClienteWithDelivery();
          tapRelaunchingQuote(ship);
          fixture.detectChanges();
          const host = fixture.nativeElement as HTMLElement;
          expect(component.shippingResolving()).toBeTrue();
          expect(host.querySelector('[data-testid="shipping-calculating"]')?.textContent).toContain('Calculando envío…');
          expect(host.querySelector('[data-testid="shipping-calculating"] app-spinner')).toBeTruthy();
          expect(host.querySelector('.notice-stub')).toBeNull();
          expect(component.shippingStatusText()).toBe('Calculando…');
          expect(component.confirmDisabled()).toBeTrue();

          // Ya en Cobro, una nueva cotización en curso: el botón de cobrar
          // espera con su texto, nunca «Define el envío para cobrar».
          quoteArrives(ship);
          expect(component.currentStepKey()).toBe('cobro');
          ship.isCalculatingShipping.set(true);
          fixture.detectChanges();
          expect(component.primaryCta().hint).toBe('Calculando envío…');
          expect(component.confirmDisabled()).toBeTrue();
          expect(host.querySelector('.notice-stub')).toBeNull();
        });

        it('Rafael 15:56 · ubicando la dirección cuenta como calculando (no «Define el envío»)', () => {
          const ship = onClienteWithDelivery();
          tapRelaunchingQuote(ship);
          fixture.detectChanges();
          quoteArrives(ship);
          expect(component.currentStepKey()).toBe('cobro');
          ship.locatingAddress.set(true);
          fixture.detectChanges();
          expect(component.shippingResolving()).toBeTrue();
          expect(component.shippingStatusText()).toBe('Calculando…');
          expect(component.primaryCta().hint).toBe('Calculando envío…');
          expect(component.confirmDisabled()).toBeTrue();
        });

        it('dirección escrita a mano ubicándose: «Calculando envío…» y Cobrar deshabilitado; al terminar se habilita', () => {
          const ship = onClienteWithDelivery();
          tapRelaunchingQuote(ship);
          fixture.detectChanges();
          quoteArrives(ship);
          expect(component.currentStepKey()).toBe('cobro');
          ship.manualAddressLocating.set(true);
          fixture.detectChanges();
          const host = fixture.nativeElement as HTMLElement;
          expect(component.shippingResolving()).toBeTrue();
          expect(component.primaryCta().hint).toBe('Calculando envío…');
          expect(component.confirmDisabled()).toBeTrue();
          expect(host.querySelector('.notice-stub')).toBeNull();

          ship.manualAddressLocating.set(false);
          fixture.detectChanges();
          expect(component.shippingResolving()).toBeFalse();
          expect(component.confirmDisabled()).toBeFalse();
        });

        it('Rafael 15:56 · el aviso «sin cobertura» solo aparece cuando el cálculo terminó', () => {
          const ship = onClienteWithDelivery();
          tapRelaunchingQuote(ship);
          fixture.detectChanges();
          const host = fixture.nativeElement as HTMLElement;
          expect(host.querySelector('.notice-stub')).toBeNull();

          ship.shippingRateId.set(null);
          ship.quoteFailure.set('no_rate');
          quoteArrives(ship, false);
          expect(component.shippingResolving()).toBeFalse();
          expect(host.querySelector('[data-testid="shipping-calculating"]')).toBeNull();
          expect(host.querySelector('.notice-stub')).toBeTruthy();
          expect(component.primaryCta().hint).toBe('Define el envío para cobrar');
          expect(component.confirmDisabled()).toBeTrue();
        });

        it('aviso «Poner precio a mano»: el monto escrito desbloquea el cobro y entra al total', () => {
          const ship = onClienteWithDelivery();
          ship.shippingRateId.set(null);
          ship.quoteFailure.set('unlocated');
          (ship.selectionMade as unknown as { emit: () => void }).emit();
          fixture.detectChanges();
          expect(component.currentStepKey()).toBe('cobro');
          expect(component.shippingBlocksCharge()).toBeTrue();

          component.onNoticeManualPrice();
          component.onNoticeManualAmount(8000);
          fixture.detectChanges();
          expect(component.shippingBlocksCharge()).toBeFalse();
          expect(component.showShippingNotice()).toBeTrue(); // modo «Envío a mano»
          expect(component.shippingCost()).toBe(8000);
          expect(component.deliveryAmount()).toBe(
            (component.cartState()?.summary?.total || 0) + 8000,
          );
        });

        it('aviso «Corregir dirección»: vuelve a Pedido con el formulario de la dirección abierto', () => {
          const ship = onClienteWithDelivery();
          ship.shippingRateId.set(null);
          ship.quoteFailure.set('no_rate');
          (ship.selectionMade as unknown as { emit: () => void }).emit();
          fixture.detectChanges();
          expect(component.currentStepKey()).toBe('cobro');
          const edit = spyOn(ship, 'editSavedAddress').and.callThrough();

          component.onNoticeFixAddress();
          fixture.detectChanges();
          expect(component.currentStepKey()).toBe('entrega');
          expect(edit).toHaveBeenCalledWith(31);
          expect(component.showPedidoDeliveryDetails()).toBeTrue();
        });

        it('con la cotización ya hecha, el envío aparece en el total desde Pedido', () => {
          const ship = onClienteWithDelivery();
          ship.shippingCost.set(4500);
          fixture.detectChanges();
          expect(component.shippingStatusText()).toBeNull();
          expect(component.totalToPay()).toBe((component.cartState()?.summary?.total || 0) + 4500);
        });

        it('si el cajero hace otra cosa mientras cotiza, no avanza solo', () => {
          const ship = onClienteWithDelivery();
          tapRelaunchingQuote(ship);
          fixture.detectChanges();
          component.onShellPointerDown();

          quoteArrives(ship);
          expect(component.currentStepKey()).toBe('entrega');
        });

        it('programado: elegir la tarifa en Pedido completa la sección y pasa a Cobro (mismo camino que la venta normal)', () => {
          open({ customer: { id: 99, first_name: 'Ana' } });
          component.editSection(0);
          scheduledMock.enabled.set(true);
          scheduledMock.active.set(true);
          scheduledMock.hasSlot.set(true);
          component.entregaChoice.set('enviar');
          fixture.detectChanges();
          wireStubs();
          fixture.detectChanges();
          const ship = shipStub();
          expect(component.currentStepKey()).toBe('entrega');

          ship.canConfirm.set(true); // rate applied
          (ship.selectionMade as unknown as { emit: () => void }).emit();
          expect(component.currentStepKey()).toBe('cobro');
        });

        it('un avance diferido no se come el clic siguiente en Cobro', () => {
          let now = 10_000;
          spyOn(performance, 'now').and.callFake(() => now);
          const ship = onClienteWithDelivery();
          tapRelaunchingQuote(ship);
          fixture.detectChanges();
          now += 2_000;
          quoteArrives(ship);
          expect(component.currentStepKey()).toBe('cobro');

          const panel = fixture.nativeElement.querySelector(
            'section.cs[data-section="cobro"] .step-panel',
          ) as HTMLElement;
          const option = document.createElement('button');
          const picked = jasmine.createSpy('picked');
          option.addEventListener('click', picked);
          panel.appendChild(option);
          now += 100;
          option.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
          expect(picked).toHaveBeenCalledTimes(1);
          option.remove();
        });
      });

      it('un avance por teclado no arma la guarda de doble clic', () => {
        let now = 10_000;
        spyOn(performance, 'now').and.callFake(() => now);
        openOnPedido();
        component.onShellKeydown(new KeyboardEvent('keydown', { key: 'x' }));
        component.onSectionInteraction('entrega');
        fixture.detectChanges();
        expect(component.currentStepKey()).toBe('cobro');

        const panel = fixture.nativeElement.querySelector(
          'section.cs[data-section="cobro"] .step-panel',
        ) as HTMLElement;
        const option = document.createElement('button');
        const picked = jasmine.createSpy('picked');
        option.addEventListener('click', picked);
        panel.appendChild(option);
        now += 100;
        option.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
        expect(picked).toHaveBeenCalledTimes(1);
        option.remove();
      });

      describe('V19 · un clic pegado al avance automático no registra la venta', () => {
        let now: number;
        let charge: jasmine.Spy;
        let draft: jasmine.Spy;

        beforeEach(() => {
          now = 50_000;
          spyOn(performance, 'now').and.callFake(() => now);
          charge = spyOn(component, 'onPrimaryConfirm');
          draft = spyOn(component, 'onSaveDraft');
        });

        const footerButton = (testId: string): HTMLButtonElement =>
          fixture.nativeElement.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement;
        /** `detail`: 1 = clic suelto, 2 = segundo de un doble clic, 0 = teclado sobre el botón. */
        const clickOn = (button: HTMLButtonElement, detail = 1): void => {
          button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }));
          fixture.detectChanges();
        };
        const clickCta = (detail = 1): void => clickOn(footerButton('pos-primary-cta'), detail);
        const pressKey = (key: string): void => {
          component.onShellKeydown({ ...keyEvent(key), detail: 0 } as unknown as KeyboardEvent);
          fixture.detectChanges();
        };
        /** «Para llevar» con un toque: el panel sigue solo hasta Cobro. */
        const tapTakeaway = (
          label: string,
          cart: Record<string, unknown> = { customer: { id: 99, first_name: 'Ana' } },
        ): void => {
          openOnPedido(cart);
          emitCta({ label, disabled: false, hint: null, kind: 'pay' });
          now += 5_000;
          component.onShellPointerDown();
          component.onSectionInteraction('entrega');
          fixture.detectChanges();
          expect(component.currentStepKey()).toBe('cobro');
        };

        for (const label of ['Cobrar $1000', 'Crear venta a crédito', 'Registrar abono $500']) {
          it(`«${label}»: ignora el clic a los 350 ms y registra con el siguiente`, () => {
            tapTakeaway(label);
            expect(footerButton('pos-primary-cta').textContent).toContain(label);
            now += 350;
            clickCta();
            expect(charge).not.toHaveBeenCalled();

            now += 400; // ya vio la sección Cobro
            clickCta();
            expect(charge).toHaveBeenCalledTimes(1);
          });
        }

        it('en celular el botón del pie tampoco registra', () => {
          tapTakeaway('Cobrar $1000');
          now += 350;
          clickOn(footerButton('pos-primary-cta-mobile'));
          expect(charge).not.toHaveBeenCalled();
        });

        it('una orden guardada tampoco se cobra con el clic pegado al avance', () => {
          tapTakeaway('Cobrar $1000', { customer: { id: 99, first_name: 'Ana' }, linkedOrderId: 321 });
          now += 350;
          clickCta();
          expect(charge).not.toHaveBeenCalled();
        });

        it('teclado: Enter en el panel, Enter sobre el botón y F9 no registran', () => {
          tapTakeaway('Crear venta a crédito');
          now += 200;
          pressKey('Enter');
          clickCta(0);
          pressKey('F9');
          expect(charge).not.toHaveBeenCalled();

          now += 600;
          pressKey('F9'); // F9 abre el cobro desde el POS; dentro de la ventana no registra
          expect(charge).not.toHaveBeenCalled();
          pressKey('Enter');
          expect(charge).toHaveBeenCalledTimes(1);
        });

        it('venta rápida: el Enter que cobraría espera, sin perder lo que ya se preparó', () => {
          openOnPedido();
          payStub().selectedMethodType.set('cash');
          payStub().selectedMethodName.set('Efectivo');
          emitCta({ label: 'Cobrar $1000', disabled: false, hint: null, kind: 'pay' });
          now += 5_000;
          component.onSectionInteraction('entrega');
          fixture.detectChanges();
          pressKey('Enter');
          now += 200;
          pressKey('Enter');
          expect(charge).not.toHaveBeenCalled();
          expect(component.quickSaleArmed()).toBeTrue();
          now += 600;
          pressKey('Enter');
          expect(charge).toHaveBeenCalledTimes(1);
        });

        it('mesa: «Guardar en mesa» no registra con el clic pegado ni con Enter', () => {
          restaurantMode.set(true);
          openOnPedido();
          component.entregaChoice.set('mesa');
          fixture.detectChanges();
          now += 5_000;
          component.onSectionInteraction('entrega');
          fixture.detectChanges();
          expect(component.primaryCta().kind).toBe('save-table');
          now += 350;
          clickCta();
          pressKey('Enter');
          expect(draft).not.toHaveBeenCalled();
          now += 400;
          clickCta();
          expect(draft).toHaveBeenCalledTimes(1);
        });

        it('«Guardar borrador», que se corre de sitio al cambiar el pie, tampoco guarda con el clic pegado', () => {
          tapTakeaway('Crear venta a crédito');
          const save = fixture.nativeElement.querySelector('.btn-draft') as HTMLButtonElement;
          now += 350;
          clickOn(save);
          expect(draft).not.toHaveBeenCalled();
          now += 400;
          clickOn(save);
          expect(draft).toHaveBeenCalledTimes(1);
        });

        it('modo edición: «Actualizar» tampoco registra con el clic pegado', () => {
          fixture.componentRef.setInput('mode', 'edit');
          fixture.componentRef.setInput('editingOrderId', 321);
          openOnPedido({ customer: { id: 99, first_name: 'Ana' } });
          now += 5_000;
          component.onSectionInteraction('entrega');
          fixture.detectChanges();
          expect(component.currentStepKey()).toBe('cobro');
          now += 350;
          clickCta();
          expect(charge).not.toHaveBeenCalled();
          now += 400;
          clickCta();
          expect(charge).toHaveBeenCalledTimes(1);
        });

        it('modo edición: al terminar de guardar, «Actualizar» pasa a «Cobrar» y el clic pegado no cobra', async () => {
          const saved = new Subject<{ id: number }>();
          const update = jasmine.createSpy('updateOrderFromEditor').and.returnValue(saved);
          Object.assign(TestBed.inject(StoreOrdersService), { updateOrderFromEditor: update });
          Object.assign(TestBed.inject(ToastService), { success: () => {}, warning: () => {}, error: () => {} });
          charge.and.callThrough();
          const pay = spyOn(component, 'onConfirm');
          fixture.componentRef.setInput('mode', 'edit');
          fixture.componentRef.setInput('editingOrderId', 321);
          openOnPedido({ customer: { id: 99, first_name: 'Ana' }, linkedOrderId: 321 });
          component.onSectionInteraction('entrega');
          fixture.detectChanges();
          expect(component.currentStepKey()).toBe('cobro');
          now += 5_000;
          clickCta(); // «Actualizar»
          expect(update).toHaveBeenCalledTimes(1);

          now += 1_500; // lo que tarda el guardado
          saved.next({ id: 321 });
          saved.complete();
          await Promise.resolve();
          fixture.detectChanges();
          wireStubs();
          emitCta({ label: 'Cobrar $1000', disabled: false, hint: null, kind: 'pay' });
          expect(component.currentStepKey()).toBe('cobro');
          expect(footerButton('pos-primary-cta').textContent).toContain('Cobrar $1000');
          expect(footerButton('pos-primary-cta').disabled).toBeFalse();

          now += 350;
          clickCta();
          pressKey('Enter');
          expect(pay).not.toHaveBeenCalled();

          now += 400;
          clickCta();
          expect(pay).toHaveBeenCalledTimes(1);
          expect(update).toHaveBeenCalledTimes(1);
        });

        it('elegir el cliente avanza solo: el clic pegado no registra', () => {
          open({ customer: null });
          emitCta({ label: 'Cobrar $1000', disabled: false, hint: null, kind: 'pay' });
          component.toggleAnonymousSale(false);
          component.editSection(1);
          fixture.detectChanges();
          now += 5_000;
          component.onSelectCustomerAndAdvance({ id: 99, first_name: 'Ana' } as unknown as PosCustomer);
          fixture.detectChanges();
          expect(component.currentStepKey()).toBe('cobro');
          now += 350;
          clickCta();
          expect(charge).not.toHaveBeenCalled();
        });

        it('avance que llega tarde (cotización del envío): el clic que iba a «Continuar» no registra', () => {
          open({ customer: { id: 99, first_name: 'Ana' } });
          component.editSection(0);
          component.entregaChoice.set('enviar');
          fixture.detectChanges();
          wireStubs();
          emitCta({ label: 'Cobrar $1000', disabled: false, hint: null, kind: 'pay' });
          const ship = shipStub();
          ship.detailsComplete = true;
          now += 5_000;
          component.onSectionInteraction('entrega', { flashMissing: false, deferred: true });
          fixture.detectChanges();
          expect(component.currentStepKey()).toBe('cobro');
          now += 150;
          clickCta();
          expect(charge).not.toHaveBeenCalled();
        });

        it('equipo lento: el plazo cuenta desde que Cobro se pinta, no desde el toque', () => {
          openOnPedido({ customer: { id: 99, first_name: 'Ana' } });
          emitCta({ label: 'Cobrar $1000', disabled: false, hint: null, kind: 'pay' });
          component.onSectionInteraction('entrega');
          now += 2_000; // el dibujo tardó 2 s
          fixture.detectChanges();
          TestBed.tick();
          now += 100;
          clickCta();
          expect(charge).not.toHaveBeenCalled();
        });

        it('«Continuar» y luego «Cobrar» con clics separados no espera; el doble clic no registra', () => {
          const continueToCobro = (): void => {
            component.editSection(1);
            fixture.detectChanges();
            now += 5_000;
            component.clienteSubStep.set(1);
            fixture.detectChanges();
            clickCta(); // «Continuar»
            expect(component.currentStepKey()).toBe('cobro');
          };
          open({ customer: { id: 99, first_name: 'Ana' } });
          component.saleMode.set('customer');
          emitCta({ label: 'Cobrar $1000', disabled: false, hint: null, kind: 'pay' });

          continueToCobro();
          now += 150;
          clickCta(2);
          expect(charge).not.toHaveBeenCalled();

          continueToCobro();
          now += 150;
          clickCta(1);
          expect(charge).toHaveBeenCalledTimes(1);
        });

        it('teclado: Enter para continuar y otro Enter para cobrar no pierde ninguno; el sostenido no cobra', () => {
          open({ customer: { id: 99, first_name: 'Ana' } });
          component.saleMode.set('customer');
          emitCta({ label: 'Cobrar $1000', disabled: false, hint: null, kind: 'pay' });
          component.editSection(1);
          component.clienteSubStep.set(1);
          fixture.detectChanges();
          now += 5_000;
          pressKey('Enter');
          expect(component.currentStepKey()).toBe('cobro');

          now += 150;
          component.onShellKeydown({ ...keyEvent('Enter'), detail: 0, repeat: true } as unknown as KeyboardEvent);
          expect(charge).not.toHaveBeenCalled();
          pressKey('Enter');
          expect(charge).toHaveBeenCalledTimes(1);
        });

        it('volver a Cobro con su propio «Editar» no pone espera', () => {
          tapTakeaway('Cobrar $1000');
          now += 5_000;
          component.editSection(0);
          component.editSection(2);
          fixture.detectChanges();
          now += 50;
          clickCta();
          expect(charge).toHaveBeenCalledTimes(1);
        });
      });

      it('volver a una sección completa no rebota hacia adelante', async () => {
        openOnPedido();
        await fixture.whenStable();
        fixture.detectChanges();
        expect(component.currentStepKey()).toBe('entrega');
      });

      it('el auto-avance nunca cobra', () => {
        openOnPedido();
        const charge = spyOn(component, 'onPrimaryConfirm');
        component.onSectionInteraction('entrega');
        component.onSectionInteraction('cobro');
        expect(component.currentStepKey()).toBe('cobro');
        expect(charge).not.toHaveBeenCalled();
      });
    });

    describe('R7/R8 · foco en la acción principal', () => {
      const settle = async (): Promise<void> => {
        fixture.detectChanges();
        await fixture.whenStable();
        await Promise.resolve();
      };

      it('al abrir en Cobro el foco queda en el panel (Enter lo atiende el shell)', async () => {
        open({ customer: null });
        await settle();
        const panel = fixture.nativeElement.querySelector('section.cs[data-section="cobro"] .step-panel');
        expect(document.activeElement).toBe(panel);
      });

      it('al abrir un paso con opción elegida, el foco queda en esa opción', async () => {
        open({ customer: null });
        component.editSection(1);
        await settle();
        const selected = fixture.nativeElement.querySelector(
          'section.cs[data-section="cliente"] [role="radio"][aria-checked="true"]',
        ) as HTMLElement;
        expect(selected).not.toBeNull();
        expect(document.activeElement).toBe(selected);
      });
    });
  });

  describe('chip compacto de cliente', () => {
    const withCustomer = () => {
      fixture.componentRef.setInput('cartState', {
        customer: { id: 99, first_name: 'Camila', last_name: 'Torres', document_type: 'CC', document_number: '52123456' },
        items: [{ id: 1, product: { name: 'Producto' } }],
        summary: { total: 10 },
      });
      component.currentStep.set(1);
      component.clienteSubStep.set(1);
      fixture.detectChanges();
    };
    const selectorEl = () => fixture.nativeElement.querySelector('app-pos-customer-selector');
    const chipBtn = (label: string) =>
      fixture.nativeElement.querySelector(`.cliente-collapsed [aria-label="${label}"]`) as HTMLButtonElement;

    const saleTypeBtn = (name: string) =>
      [...fixture.nativeElement.querySelectorAll('[aria-label="Tipo de venta"] [role="radio"]')].find((b) =>
        (b as HTMLElement).textContent?.includes(name),
      ) as HTMLButtonElement;

    it('4b: con cliente no hay tarjeta intermedia; «Cliente registrado» muestra nombre y documento', () => {
      withCustomer();
      expect(selectorEl()).toBeNull();
      expect(fixture.nativeElement.querySelector('.cliente-collapsed')).toBeNull();
      const registered = saleTypeBtn('Cliente registrado');
      expect(registered.textContent).toContain('Camila Torres');
      expect(registered.textContent).toContain('CC 52123456');
    });

    it('el detalle del cliente agrega el establecimiento elegido en el buscador', () => {
      fixture.componentRef.setInput('cartState', {
        customer: {
          id: 99, legal_name: 'ACME SAS', document_type: 'NIT', document_number: '900123',
          preferred_address_id: 11,
          addresses: [
            { id: 10, label: 'Sede Norte', address_line1: 'Calle 10', is_primary: true },
            { id: 11, label: 'Sede Sur', address_line1: 'Calle 11', is_primary: false },
          ],
        },
        items: [{ id: 1, product: { name: 'Producto' } }],
        summary: { total: 10 },
      });
      component.currentStep.set(1);
      component.clienteSubStep.set(1);
      fixture.detectChanges();
      expect(component.customerChipDetail()).toBe('NIT 900123 · Sede Sur');
      // Persona jurídica: se muestra la razón social, no "Cliente sin nombre".
      expect(component.customerDisplayName).toBe('ACME SAS');
      expect(saleTypeBtn('Cliente registrado').textContent).toContain('NIT 900123 · Sede Sur');
    });

    it('4b: «Consumidor final» con un clic quita el cliente (reemplaza «Quitar cliente» de la tarjeta)', () => {
      posSettings.set({ allow_anonymous_sales: true });
      withCustomer();
      const cleared = jasmine.createSpy('cleared');
      component.customerCleared.subscribe(cleared);
      saleTypeBtn('Consumidor final').click();
      fixture.detectChanges();
      expect(cleared).toHaveBeenCalledTimes(1);
      expect(component.isAnonymousSale()).toBeTrue();
      expect(component.customerPickerOpen()).toBeFalse();
    });

    it('Rafael 15:21 (4): la línea del cliente en «Pedido» antepone la etiqueta de la dirección', () => {
      const cart = (label: string | null) => ({
        customer: {
          id: 5, first_name: 'Rosa',
          addresses: [{ id: 30, label, address_line1: 'Carrera 35 con Calle 14h', city: 'Riohacha', is_primary: true }],
        },
        items: [{ id: 1, product: { name: 'Producto' } }],
        summary: { total: 10 },
      });
      Object.defineProperty(component, 'shippingStep', {
        value: () => ({
          requiresAddress: () => true,
          addressSummary: () => 'Carrera 35 con Calle 14h, Riohacha',
          addressId: () => 30,
        }),
        configurable: true,
      });
      fixture.componentRef.setInput('cartState', cart('Casa'));
      expect(component.pedidoCustomerLine()).toBe('Rosa · Casa · Carrera 35 con Calle 14h, Riohacha');
      fixture.componentRef.setInput('cartState', cart(null));
      expect(component.pedidoCustomerLine()).toBe('Rosa · Carrera 35 con Calle 14h, Riohacha');
    });

    it('sin cliente el selector aparece', () => {
      component.currentStep.set(1);
      component.clienteSubStep.set(1);
      fixture.detectChanges();
      expect(selectorEl()).not.toBeNull();
    });

    it('al seleccionar un cliente el selector forzado vuelve a cerrarse', () => {
      component.customerPickerOpen.set(true);
      component.onSelectCustomerAndAdvance({ id: 99, first_name: 'Ana' } as any);
      expect(component.customerPickerOpen()).toBeFalse();
    });
  });

  it('Entrega-llevar avanza; mesa sin mesa abre el picker sin avanzar', () => {
    const stub = TestBed.runInInjectionContext(() => new EntregaStub());
    Object.defineProperty(component, 'entregaStep', {
      value: () => stub,
      configurable: true,
    });
    const advance = component as unknown as { advanceEntrega: () => void };
    // Llevar (default) → avanza.
    component.entregaChoice.set('llevar');
    advance.advanceEntrega();
    expect(component.currentStep()).toBe(1);

    // Mesa sin mesa → abre picker, no avanza.
    component.currentStep.set(0);
    component.entregaChoice.set('mesa');
    stub.needsTableFlag = true;
    advance.advanceEntrega();
    expect(stub.openTablePicker()).toBeTrue();
    expect(component.currentStep()).toBe(0);

    // Con mesa → avanza.
    stub.needsTableFlag = false;
    advance.advanceEntrega();
    expect(component.currentStep()).toBe(1);
  });

  describe('adiciones ya no obligan a programar (QUI-999)', () => {
    const cartWithOptions = () =>
      checkoutCart(new Date(), {
        items: [{ product: { id: '7', name: 'Torta' }, quantity: 1, unitPrice: 6000,
          finalPrice: 6000, totalPrice: 6000, taxAmount: 0, option_ids: [11],
          option_labels: ['Fresas'], option_delta: 5000 }],
      });

    it('al cobrar, un carrito con adiciones no activa el pedido programado', () => {
      scheduledMock.enabled.set(true);
      fixture.componentRef.setInput('mode', 'create-payment');
      fixture.componentRef.setInput('cartState', cartWithOptions());
      fixture.detectChanges();
      expect(scheduledMock.active()).toBe(false);
      expect(component.scheduledActive()).toBe(false);
    });
  });

  describe('pedido programado (corrección de UX: fuera de Cobro)', () => {
    const pickerSections = (): string[] =>
      fixture.debugElement
        .queryAll(By.directive(ScheduledOrderPickerStub))
        .map((d) => (d.componentInstance as ScheduledOrderPickerStub).section());

    /** Programa el pedido y elige Domicilio, como haría el cajero (R1). */
    const activate = (): void => {
      scheduledMock.enabled.set(true);
      scheduledMock.active.set(true);
      component.entregaChoice.set('enviar');
      fixture.detectChanges();
    };

    it('QUI-1001: fuera de restaurante el bloque de pedido programado no aparece', () => {
      fixture.detectChanges();
      expect(pickerSections()).toEqual(['chip', 'panel']);

      industryAllowsScheduled.set(false);
      fixture.detectChanges();
      expect(component.scheduledOrdersAvailable()).toBeFalse();
      expect(pickerSections()).toEqual([]);

      industryAllowsScheduled.set(true);
      fixture.detectChanges();
      expect(pickerSections()).toEqual(['chip', 'panel']);
    });

    it('el toggle vive en Pedido y Cobro no muestra nada de entrega programada', () => {
      fixture.detectChanges();
      expect(pickerSections()).toEqual(['chip', 'panel']);
      const cobroPanel = fixture.debugElement
        .query(By.directive(PaymentStub))
        .nativeElement.closest('.step-panel') as HTMLElement;
      expect(cobroPanel.querySelector('app-pos-scheduled-order-picker')).toBeNull();

      activate();
      const cobro = fixture.debugElement
        .query(By.directive(PaymentStub))
        .nativeElement.closest('.step-panel') as HTMLElement;
      expect(cobro.querySelector('app-pos-scheduled-order-picker')).toBeNull();
      // ADENDA-3: sin paso Envío, el resumen aparte ya no se pinta; día y
      // franja quedan en la zona de Pedido, su fila contraída y el Resumen.
      expect(pickerSections()).toEqual(['chip', 'panel']);
    });

    it('ADENDA-3 · activo con Domicilio: sin paso Envío; método, cliente, dirección y costo en Pedido como la venta normal', () => {
      activate();
      expect(component.stepKeys()).toEqual(['entrega', 'cliente', 'cobro']);
      expect(component.steps().map((st) => st.label)).toEqual(['Pedido', 'Cliente', 'Cobro']);
      expect(component.addressInCliente()).toBeFalse();
      expect(component.unifiedDelivery()).toBeTrue();
      const shipping = fixture.debugElement.query(By.directive(ShippingStub)).componentInstance as ShippingStub;
      expect(shipping.embedded()).toBeTrue();
      expect(shipping.detailsInCliente()).toBeTrue();
      const entrega = fixture.debugElement.query(By.directive(EntregaStub));
      expect((entrega.nativeElement as HTMLElement).closest('[hidden]')).toBeNull();
      expect((entrega.componentInstance as EntregaStub).unified()).toBeTrue();
      // La zona de día/franja va antes del bloque de cliente y dirección.
      const zone = fixture.nativeElement.querySelector('.sched-zone') as HTMLElement;
      const delivery = fixture.nativeElement.querySelector('[data-testid="pedido-delivery"]') as HTMLElement;
      expect(zone.compareDocumentPosition(delivery) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('ADENDA-3 · activar y quitar la programación no desmonta el motor de envío (método, dirección y precio a mano se conservan)', () => {
      activate();
      const before = fixture.debugElement.query(By.directive(ShippingStub)).componentInstance as ShippingStub;
      before.useCustomShippingRate();
      before.onShippingCostChange(7000);
      scheduledMock.reset();
      fixture.detectChanges();
      const after = fixture.debugElement.query(By.directive(ShippingStub)).componentInstance as ShippingStub;
      expect(after).toBe(before);
      expect(after.manualCostOverride()).toBeTrue();
      expect(after.shippingCost()).toBe(7000);
      expect(component.stepKeys()).toEqual(['entrega', 'cliente', 'cobro']);
    });

    it('ADENDA-3 §11 · tarifa de la tienda en $0: el Resumen y la fila de Pedido dicen «Envío gratis»', () => {
      fixture.componentRef.setInput('cartState', checkoutCart(new Date('2026-11-10T12:00:00.000Z')));
      fixture.detectChanges();
      activate();
      wireStubs();
      fixture.detectChanges();
      const ship = fixture.debugElement.query(By.directive(ShippingStub)).componentInstance as ShippingStub;
      ship.shippingCost.set(0);
      ship.isFreeConfiguredRate.set(true);
      fixture.detectChanges();
      expect(component.freeShipping()).toBeTrue();
      const free = fixture.nativeElement.querySelector('[data-testid="summary-free-shipping"]') as HTMLElement;
      expect(free.textContent?.trim()).toBe('Envío gratis');

      // Un precio puesto a mano en $0 no es «Envío gratis» de la tienda.
      ship.isFreeConfiguredRate.set(false);
      ship.manualCostOverride.set(true);
      fixture.detectChanges();
      expect(component.freeShipping()).toBeFalse();
      expect(fixture.nativeElement.querySelector('[data-testid="summary-free-shipping"]')).toBeNull();
    });

    it('ajuste de programados apagado: no aparece la zona ni la fila programada', () => {
      scheduledMock.enabled.set(false);
      scheduledMock.active.set(false);
      component.entregaChoice.set('enviar');
      fixture.detectChanges();
      expect(component.scheduledActive()).toBeFalse();
      expect(fixture.nativeElement.querySelector('[data-testid="summary-scheduled"]')).toBeNull();
      expect(component.stepKeys()).toEqual(['entrega', 'cliente', 'cobro']);
    });

    describe('S1 · exige cliente', () => {
      const withCustomer = (): void => {
        fixture.componentRef.setInput('cartState', checkoutCart(new Date('2026-11-10T12:00:00.000Z')));
        fixture.detectChanges();
      };

      it('sin cliente no deja salir de Cliente aunque tenga día y franja, y lo pide', () => {
        activate();
        scheduledMock.hasSlot.set(true);
        component.currentStep.set(1);
        fixture.detectChanges();
        component.nextStep();
        expect(component.currentStepKey()).toBe('cliente');
        expect(component.showCustomerError()).toBeTrue();
        expect(scheduledMock.showValidation()).toBeTrue();
        expect(component.customerMandatory()).toBeTrue();
        expect(component.customerErrorMessage()).toContain('pedido programado');
      });

      it('sin cliente, el stepper tampoco salta a Entrega ni a Cobro', () => {
        activate();
        scheduledMock.hasSlot.set(true);
        component.currentStep.set(1);
        fixture.detectChanges();
        component.goToStep(2);
        expect(component.currentStepKey()).toBe('cliente');
      });

      it('con cliente pero sin día y franja sigue bloqueado en Cliente', () => {
        withCustomer();
        activate();
        component.currentStep.set(1);
        fixture.detectChanges();
        component.nextStep();
        expect(component.currentStepKey()).toBe('cliente');
        expect(scheduledMock.showValidation()).toBeTrue();
      });

      it('con cliente, día y franja avanza a Cobro (sin paso Envío)', () => {
        withCustomer();
        activate();
        scheduledMock.hasSlot.set(true);
        component.currentStep.set(1);
        fixture.detectChanges();
        component.nextStep();
        expect(component.currentStepKey()).toBe('cobro');
      });

      it('queda en "Con Cliente": no ofrece venta anónima ni alias y fuerza el modo cliente', () => {
        posSettings.set({ allow_anonymous_sales: true, allow_alias_sales: true });
        fixture.detectChanges();
        expect(component.canBeAnonymous()).toBeTrue();
        activate();
        expect(component.canBeAnonymous()).toBeFalse();
        expect(component.canBeAlias()).toBeFalse();
        component.saleMode.set('anonymous');
        fixture.detectChanges();
        expect(component.saleMode()).toBe('customer');
        component.saleMode.set('alias');
        fixture.detectChanges();
        expect(component.saleMode()).toBe('customer');
      });

      it('sin pedido programado nada cambia: la venta anónima sigue disponible', () => {
        posSettings.set({ allow_anonymous_sales: true });
        scheduledMock.enabled.set(true);
        fixture.detectChanges();
        expect(component.canBeAnonymous()).toBeTrue();
        component.currentStep.set(1);
        component.saleMode.set('anonymous');
        component.clientePicked.set(true);
        component.attemptNextStep();
        expect(component.currentStepKey()).toBe('cobro');
      });
    });

    describe('S4 · cerrar el modal conserva el pedido programado', () => {
      it('cerrar y reabrir no limpia el estado programado', () => {
        activate();
        scheduledMock.hasSlot.set(true);
        scheduledMock.resetCalls = 0;
        fixture.componentRef.setInput('isOpen', false);
        fixture.detectChanges();
        expect(scheduledMock.resetCalls).toBe(0);
        expect(scheduledMock.active()).toBeTrue();
        expect(scheduledMock.hasSlot()).toBeTrue();

        fixture.componentRef.setInput('isOpen', true);
        fixture.detectChanges();
        expect(scheduledMock.resetCalls).toBe(0);
        expect(scheduledMock.active()).toBeTrue();
        expect(component.scheduledActive()).toBeTrue();
        expect(component.entregaChoice()).toBe('enviar');
      });

      it('al cerrar con el botón del modal tampoco lo limpia', () => {
        activate();
        scheduledMock.resetCalls = 0;
        component.onModalClosed();
        fixture.detectChanges();
        expect(scheduledMock.resetCalls).toBe(0);
        expect(scheduledMock.active()).toBeTrue();
      });

      it('vaciar el carrito sí descarta el pedido programado', () => {
        fixture.componentRef.setInput('cartState', checkoutCart(new Date('2026-11-10T12:00:00.000Z')));
        fixture.detectChanges();
        activate();
        scheduledMock.resetCalls = 0;
        fixture.componentRef.setInput('cartState', checkoutCart(new Date('2026-11-10T12:00:00.000Z'), { items: [] }));
        fixture.detectChanges();
        expect(scheduledMock.resetCalls).toBeGreaterThan(0);
        expect(scheduledMock.active()).toBeFalse();
      });

      it('abrir otra venta descarta la programación de la anterior', () => {
        fixture.componentRef.setInput('cartState', checkoutCart(new Date('2026-11-10T12:00:00.000Z')));
        fixture.detectChanges();
        activate();
        scheduledMock.hasSlot.set(true);
        scheduledMock.resetCalls = 0;
        fixture.componentRef.setInput('isOpen', false);
        fixture.detectChanges();
        fixture.componentRef.setInput('cartState', checkoutCart(new Date('2026-11-10T15:00:00.000Z')));
        fixture.componentRef.setInput('isOpen', true);
        fixture.detectChanges();
        expect(scheduledMock.resetCalls).toBeGreaterThan(0);
        expect(scheduledMock.active()).toBeFalse();
        expect(component.scheduledActive()).toBeFalse();
      });

      it('cambiar de mesa descarta la programación de la mesa anterior', () => {
        fixture.componentRef.setInput('tableId', 42);
        fixture.detectChanges();
        activate();
        scheduledMock.resetCalls = 0;
        fixture.componentRef.setInput('tableId', 15);
        fixture.detectChanges();
        expect(scheduledMock.resetCalls).toBeGreaterThan(0);
        expect(scheduledMock.active()).toBeFalse();
      });
    });

    it('inactivo, el orden de pasos de siempre no cambia', () => {
      scheduledMock.enabled.set(true);
      component.entregaChoice.set('llevar');
      fixture.detectChanges();
      expect(component.stepKeys()).toEqual(['entrega', 'cliente', 'cobro']);
      component.currentStep.set(1);
      component.saleMode.set('anonymous');
      component.clientePicked.set(true);
      component.attemptNextStep();
      expect(component.currentStepKey()).toBe('cobro');
    });
  });

  it('flip enviar deja el envío dentro de Pedido (sin paso Envío) y volver a llevar lo quita', () => {
    component.entregaChoice.set('llevar');
    fixture.detectChanges();
    expect(component.stepKeys()).not.toContain('envio');
    expect(component.unifiedDelivery()).toBeFalse();

    component.onEntregaChoiceChange('enviar');
    fixture.detectChanges();
    expect(component.stepKeys()).toEqual(['entrega', 'cliente', 'cobro']);
    expect(component.unifiedDelivery()).toBeTrue();

    component.onEntregaChoiceChange('llevar');
    fixture.detectChanges();
    expect(component.stepKeys()).not.toContain('envio');
    expect(component.unifiedDelivery()).toBeFalse();
  });

  it(`Para llevar estampa is_takeaway al anexar a mesa`, () => {
    restaurantMode.set(true);
    component.entregaChoice.set('llevar');
    const stub = TestBed.runInInjectionContext(() => new EntregaStub());
    (stub as any).effectiveTableId = () => null;
    Object.defineProperty(component, 'entregaStep', {
      value: () => stub,
      configurable: true,
    });
    fixture.detectChanges();
    expect(component.isTakeawayOrder()).toBeTrue();

    fixture.componentRef.setInput('cartState', {
      items: [
        {
          itemType: 'product',
          product: { id: 7, name: 'Pollo' },
          quantity: 1,
          unitPrice: 10000,
          finalPrice: 10000,
          totalPrice: 10000,
          taxAmount: 0,
        },
      ],
    } as any);
    fixture.detectChanges();

    const sent: unknown[] = [];
    (integrationMock as any).addItemsToTableSession = (
      _sessionId: number,
      items: unknown[],
    ) => {
      sent.push(items);
      return of({ order: { id: 11, order_items: [] } });
    };
    (integrationMock as any).maybeFireKitchen = () => of(null);
    (component as any).toastService = {
      success: () => {},
      warning: () => {},
      error: () => {},
    };
    (component as any).cartService = { clearCart: () => of({}) };

    (
      component as unknown as {
        appendToTableAndFire: (state: any, session: any) => void;
      }
    ).appendToTableAndFire(component.cartState() as any, {
      id: 3,
      order_id: 11,
    });

    expect(sent.length).toBe(1);
    expect((sent[0] as any[])[0]).toEqual(
      jasmine.objectContaining({ product_id: 7, is_takeaway: true }),
    );
  });

  it(`Consumo en mesa no marca takeaway salvo línea explícita`, () => {
    restaurantMode.set(true);
    component.entregaChoice.set('mesa');
    const stub = TestBed.runInInjectionContext(() => new EntregaStub());
    (stub as any).effectiveTableId = () => 5;
    Object.defineProperty(component, 'entregaStep', {
      value: () => stub,
      configurable: true,
    });
    fixture.detectChanges();
    expect(component.isTakeawayOrder()).toBeFalse();

    fixture.componentRef.setInput('cartState', {
      items: [
        {
          itemType: 'product',
          product: { id: 9, name: 'Bandeja' },
          quantity: 2,
          unitPrice: 15000,
          finalPrice: 15000,
          totalPrice: 30000,
          taxAmount: 0,
        },
        {
          itemType: 'product',
          product: { id: 10, name: 'Jugo' },
          quantity: 1,
          unitPrice: 5000,
          finalPrice: 5000,
          totalPrice: 5000,
          taxAmount: 0,
          isTakeaway: true,
        },
      ],
    } as any);
    fixture.detectChanges();

    const sent: unknown[] = [];
    (integrationMock as any).addItemsToTableSession = (
      _sessionId: number,
      items: unknown[],
    ) => {
      sent.push(items);
      return of({ order: { id: 12, order_items: [] } });
    };
    (integrationMock as any).maybeFireKitchen = () => of(null);
    (component as any).toastService = {
      success: () => {},
      warning: () => {},
      error: () => {},
    };
    (component as any).cartService = { clearCart: () => of({}) };

    (
      component as unknown as {
        appendToTableAndFire: (state: any, session: any) => void;
      }
    ).appendToTableAndFire(component.cartState() as any, {
      id: 4,
      order_id: 12,
    });

    expect(sent.length).toBe(1);
    const lines = sent[0] as any[];
    expect(lines[0]).toEqual({
      product_id: 9,
      quantity: 2,
      product_variant_id: undefined,
      // QUI-1362 — vacío a propósito: el servidor exige las obligatorias.
      option_ids: [],
    });
    expect(lines[1]).toEqual(
      jasmine.objectContaining({ product_id: 10, is_takeaway: true }),
    );
  });

  it(`propaga notas de los ítems del carrito al agregar a la sesión de mesa`, () => {
    restaurantMode.set(true);
    component.entregaChoice.set('mesa');
    fixture.detectChanges();

    fixture.componentRef.setInput('cartState', {
      items: [
        {
          itemType: 'product',
          product: { id: 15, name: 'Hamburguesa' },
          quantity: 1,
          unitPrice: 20000,
          finalPrice: 20000,
          totalPrice: 20000,
          taxAmount: 0,
          notes: 'Sin cebolla y término medio',
        },
        {
          itemType: 'product',
          product: { id: 16, name: 'Gaseosa' },
          quantity: 1,
          unitPrice: 5000,
          finalPrice: 5000,
          totalPrice: 5000,
          taxAmount: 0,
          notes: '   ',
        },
      ],
    } as any);
    fixture.detectChanges();

    const sent: unknown[] = [];
    (integrationMock as any).addItemsToTableSession = (
      _sessionId: number,
      items: unknown[],
    ) => {
      sent.push(items);
      return of({ order: { id: 15, order_items: [] } });
    };
    (integrationMock as any).maybeFireKitchen = () => of(null);
    (component as any).toastService = {
      success: () => {},
      warning: () => {},
      error: () => {},
    };
    (component as any).cartService = { clearCart: () => of({}) };

    (
      component as unknown as {
        appendToTableAndFire: (state: any, session: any) => void;
      }
    ).appendToTableAndFire(component.cartState() as any, {
      id: 5,
      order_id: 15,
    });

    expect(sent.length).toBe(1);
    const lines = sent[0] as any[];
    expect(lines[0]).toEqual(
      jasmine.objectContaining({
        product_id: 15,
        notes: 'Sin cebolla y término medio',
      }),
    );
    expect(lines[1].notes).toBeUndefined();
  });

  describe('QUI-1277 — «Guardar en mesa y enviar a cocina»', () => {
    const cartLine = (id: number, quantity: number, extra: object = {}) => ({
      itemType: 'product',
      product: { id, name: `P${id}`, product_type: 'prepared' },
      quantity, unitPrice: 1000, finalPrice: 1000, totalPrice: 1000, taxAmount: 0,
      ...extra,
    });
    /** Forma real de la cuenta de mesa: `item_type`, sin `product_type`. */
    const orderLine = (id: number, product_id: number, quantity: number, extra: object = {}) => ({
      id, product_id, product_variant_id: null, variant_label: null,
      product_name: `P${product_id}`, quantity, unit_price: '1000', total_price: '1000',
      inventory_consumed_at_fire: false, item_type: 'prepared', notes: null,
      order_item_options: [], is_takeaway: false, cancelled_at: null, kitchen_ticket_items: [],
      ...extra,
    });

    function save(items: object[], order_items: object[], order: object = {}): jasmine.Spy {
      restaurantMode.set(true);
      component.entregaChoice.set('mesa');
      fixture.componentRef.setInput('cartState', { items } as any);
      fixture.detectChanges();
      const fire = jasmine.createSpy('maybeFireKitchen').and.returnValue(of(null));
      (integrationMock as any).addItemsToTableSession = () => of({ order: { id: 21, order_items, ...order } });
      (integrationMock as any).maybeFireKitchen = fire;
      (component as any).toastService = { success: () => {}, warning: () => {}, error: () => {} };
      (component as any).cartService = { clearCart: () => of({}) };
      (component as any).appendToTableAndFire(component.cartState(), { id: 6, order_id: 21 });
      return fire;
    }

    it('envía los preparados recién guardados y no el producto que no se prepara', () => {
      const fire = save(
        [cartLine(1, 1, { option_ids: [5, 6] }), cartLine(2, 1)],
        [orderLine(101, 1, 1), orderLine(102, 2, 1, { item_type: 'physical' })],
      );
      expect(fire).toHaveBeenCalledOnceWith(21, [101]);
    });

    it('QUI-1507: una mesa con solo una gaseosa elegida también saca su comanda; el agua no', () => {
      const fire = save(
        [cartLine(2, 1), cartLine(3, 1)],
        [
          orderLine(90, 2, 1, { item_type: 'physical' }),
          orderLine(102, 2, 1, { item_type: 'physical' }),
          orderLine(103, 3, 1, { item_type: 'physical' }),
        ],
        { kitchen_paper_pending_item_ids: [90, 102] },
      );
      expect(fire).toHaveBeenCalledOnceWith(21, [102]);
    });

    it('no reenvía la misma línea de una ronda anterior, enviada o sin enviar', () => {
      const fire = save(
        [cartLine(1, 1)],
        [
          orderLine(90, 1, 1, { inventory_consumed_at_fire: true }),
          orderLine(91, 1, 1),
          orderLine(101, 1, 1),
        ],
      );
      expect(fire).toHaveBeenCalledOnceWith(21, [101]);
    });

    it('dos líneas iguales del carrito (adiciones distintas) salen las dos', () => {
      const fire = save(
        [cartLine(1, 1, { option_ids: [5] }), cartLine(1, 1, { option_ids: [6] })],
        [orderLine(101, 1, 1), orderLine(102, 1, 1)],
      );
      expect([...fire.calls.mostRecent().args[1]].sort()).toEqual([101, 102]);
    });

    it('«usar stock» (skipKds) no va a cocina', () => {
      const fire = save(
        [cartLine(1, 1, { skipKds: true }), cartLine(3, 2)],
        [orderLine(101, 1, 1), orderLine(102, 3, 2)],
      );
      expect(fire).toHaveBeenCalledOnceWith(21, [102]);
    });
  });

  it('QUI-1484: el cargo a habitación imprime la comanda de su envío', () => {
    const print = spyOn((component as any).kitchenTicketPrint, 'printAfterFire');
    fixture.componentRef.setInput('cartState', {
      items: [{ itemType: 'product', product: { id: 1, name: 'P1' }, quantity: 1, unitPrice: 1000, finalPrice: 1000, totalPrice: 1000, taxAmount: 0 }],
      customer: null,
    } as any);
    (integrationMock as any).createCounterDraftOrder = () => of({ id: 40, order_items: [] });
    (integrationMock as any).fireCounterOrder = () =>
      of({ kitchen_ticket_id: 5, kitchen_ticket_ids: [5, 6], order_id: 40, fired_item_ids: [1] });
    (component as any).lodgingReservations = { chargeToRoom: () => of({ message: 'Cargado' }) };
    (component as any).toastService = { success: () => {}, warning: () => {}, error: () => {} };
    (component as any).cartService = { clearCart: () => of({}) };
    component.onRoomChargeConfirmed({ reservation_room_id: 3 } as any);
    expect(print).toHaveBeenCalledOnceWith([5, 6], undefined, 40);
  });

  it(`Al abrir con mesa vinculada, auto-selecciona entrega 'mesa' y no 'llevar'`, () => {
    restaurantMode.set(true);
    fixture.componentRef.setInput('isOpen', false);
    fixture.detectChanges();
    fixture.componentRef.setInput('tableId', 42);
    fixture.componentRef.setInput('initialEntrega', 'llevar');
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();

    expect(component.entregaChoice()).toBe('mesa');
    expect(component.isTakeawayOrder()).toBeFalse();
  });

  const prepareShippingEdit = () => {
    const state = {
      items: [{ product: { id: '7', name: 'Producto' }, quantity: 1,
        unitPrice: 1000, finalPrice: 1000, totalPrice: 1000, taxAmount: 0 }],
      customer: { id: 99, first_name: 'Cliente' }, summary: { total: 1000 },
      appliedDiscounts: [], linkedOrderId: 700,
      shippingContext: { orderId: 700, customerId: 99, deliveryType: 'direct_delivery',
        shippingAddressId: 33, shippingMethodId: 7, shippingRateId: 88, shippingCost: 12500.5 },
    };
    const update = jasmine.createSpy('updateOrderFromEditor').and.returnValue(of({ id: 700 }));
    (TestBed.inject(StoreOrdersService) as any).updateOrderFromEditor = update;
    const error = jasmine.createSpy('error');
    Object.assign(TestBed.inject(ToastService), { error, success: () => {}, warning: () => {} });
    fixture.componentRef.setInput('isOpen', false);
    fixture.detectChanges();
    fixture.componentRef.setInput('mode', 'edit');
    fixture.componentRef.setInput('editingOrderId', 700);
    fixture.componentRef.setInput('initialEntrega', 'enviar');
    fixture.componentRef.setInput('cartState', state);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    wireStubs();
    fixture.detectChanges();
    const ship = (component as any).shippingStep() as ShippingStub;
    // Deliberately wrong automatic defaults recreate the previously destructive child.
    ship.shippingCost.set(100);
    ship.shippingContext.set({ deliveryType: 'home_delivery', shippingMethodId: 1,
      shippingAddressId: 1, shippingCost: 100, shippingRateId: 2 });
    return { state, update, error, ship };
  };

  describe('«Actualizar» un pedido que conserva parte de un abono devuelto', () => {
    const save = async (states: string[]) => {
      const { update, error } = prepareShippingEdit();
      const order = {
        id: 700, order_number: 'POS-7', state: 'created',
        payments: states.map((state, id) => ({ id, state, amount: 40000 })),
      };
      update.and.returnValue(of(order));
      const emitted = jasmine.createSpy('editorUpdated');
      component.editorUpdated.subscribe(emitted);
      component.onPrimaryConfirm();
      await Promise.resolve();
      expect(emitted).toHaveBeenCalledOnceWith(order as any);
      return error;
    };

    it('no pasa a cobrar: manda a cobrar desde el detalle de la orden', async () => {
      const error = await save(['partially_refunded', 'cancelled']);

      expect(error).toHaveBeenCalledOnceWith(
        'La orden POS-7 tiene un abono devuelto en parte. Cobra lo que falta desde el detalle de la orden.',
      );
      expect((component as any).postEditPaymentMode()).toBeFalse();
    });

    for (const state of ['', 'pending', 'failed', 'cancelled', 'refunded', 'succeeded']) {
      it(`con pago «${state || 'ninguno'}» pasa a cobrar igual que siempre`, async () => {
        const error = await save(state ? [state] : []);

        expect(error).not.toHaveBeenCalled();
        expect((component as any).postEditPaymentMode()).toBeTrue();
      });
    }
  });

  // QUI-1435 — «Actualizar» → cambiar cliente → «Cobrar» cobraba lo guardado antes del cambio.
  for (const [label, total] of [['el cupón se cae y sube el total', 1200], ['el total queda igual', 1000]] as const) {
    it(`si después de «Actualizar» cambia el cliente y ${label}, vuelve a pedir «Actualizar»`, async () => {
      const { state, update } = prepareShippingEdit();
      update.and.returnValue(of({ id: 700, order_number: 'POS-7', state: 'created', payments: [] }));
      component.onPrimaryConfirm();
      await Promise.resolve();
      fixture.detectChanges();
      expect(component.effectiveMode()).toBe('create-payment');

      const changed = { ...state, customer: { id: 5, first_name: 'Otro' }, summary: { total }, hasUnsavedChanges: true };
      fixture.componentRef.setInput('cartState', changed);
      fixture.detectChanges();
      expect(component.effectiveMode()).toBe('edit');

      const pay = spyOn(payStub(), 'requestSubmit');
      component.onPrimaryConfirm();
      await Promise.resolve();
      expect(pay).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledTimes(2);

      fixture.componentRef.setInput('cartState', { ...changed, hasUnsavedChanges: false });
      fixture.detectChanges();
      expect(component.effectiveMode()).toBe('create-payment');
    });
  }

  it('QUI-1224: al guardar una orden modificada, la caja conserva su presentación', () => {
    const { state, update } = prepareShippingEdit();
    const base = { itemType: 'product', quantity: 1, taxAmount: 0 };
    fixture.componentRef.setInput('cartState', {
      ...state,
      items: [
        { ...base, product: { id: '7', name: 'Cerveza' }, unitPrice: 30000, finalPrice: 30000, totalPrice: 30000,
          applied_price_tier_id: 5, scanned_barcode: '7700000000066', is_package_unit: true, units_per_package: 6 },
        { ...base, product: { id: '7', name: 'Cerveza' }, unitPrice: 6000, finalPrice: 6000, totalPrice: 6000 },
      ],
    });
    fixture.detectChanges();

    component.onPrimaryConfirm();

    const items = update.calls.mostRecent().args[1].items;
    expect(items.map((item: any) => item.applied_price_tier_id ?? null)).toEqual([5, null]);
    expect(items.map((item: any) => item.scanned_barcode ?? null)).toEqual(['7700000000066', null]);
    // QUI-1435 — sin código puesto lo dice: omitirlo le devolvía a la orden el que se quitó.
    expect(update.calls.mostRecent().args[1].coupon_code).toBeNull();
  });

  for (const [label, own, expected] of [
    ['la línea que ya la tiene la conserva', true, [undefined, 31]],
    ['sin dueña, la toma una sola línea', false, [31, undefined]],
  ] as const) {
    it(`QUI-1501: el mismo servicio dos veces no comparte la cita guardada: ${label}`, () => {
      const { state, update } = prepareShippingEdit();
      const saved = { date: '2026-12-10', start_time: '10:00', end_time: '11:00' };
      const line = { itemType: 'service', product: { id: '7', name: 'Corte' }, quantity: 1,
        unitPrice: 1000, finalPrice: 1000, totalPrice: 1000, taxAmount: 0 };
      fixture.componentRef.setInput('cartState', {
        ...state,
        items: [line, own ? { ...line, booking: { ...saved, booking_id: 31 } } : line],
        pendingBookings: [{ ...saved, id: 31, product_id: 7 }],
      });
      fixture.detectChanges();

      component.onPrimaryConfirm();

      const items = update.calls.mostRecent().args[1].items;
      expect(items.map((item: any) => item.booking?.booking_id)).toEqual([...expected]);
    });
  }

  it('QUI-1357: el editor recibe el motivo solo en la línea con precio cambiado', () => {
    const { state, update } = prepareShippingEdit();
    const base = { itemType: 'product', quantity: 1, unitPrice: 1000, finalPrice: 1000, totalPrice: 1000, taxAmount: 0 };
    fixture.componentRef.setInput('cartState', {
      ...state,
      items: [
        { ...base, product: { id: '7', name: 'Corte' }, isPriceOverridden: true, priceOverrideReason: 'Convenio' },
        { ...base, product: { id: '8', name: 'Barba' }, isPriceOverridden: false, priceOverrideReason: 'viejo' },
      ],
    });
    fixture.detectChanges();

    component.onPrimaryConfirm();

    const items = update.calls.mostRecent().args[1].items;
    expect(items[0].price_override_reason).toBe('Convenio');
    expect('is_price_overridden' in items[0]).toBeFalse();
    expect('price_override_reason' in items[1]).toBeFalse();
  });

  // Hotfix G — «Cobrar» en modo edición guarda por el editor: la nota de cada
  // línea viaja en `notes` (vacía la borra) y no se copia a `description`.
  it('hotfix G: el editor recibe la nota editada de cada línea en `notes`, sin duplicarla en `description`', () => {
    const { state, update } = prepareShippingEdit();
    fixture.componentRef.setInput('cartState', {
      ...state,
      items: [
        { itemType: 'product', product: { id: '7', name: 'Hamburguesa' }, notes: ' con cebolla\nsin tomate ',
          quantity: 1, unitPrice: 1000, finalPrice: 1000, totalPrice: 1000, taxAmount: 0 },
        { itemType: 'product', product: { id: '8', name: 'Papas' },
          quantity: 1, unitPrice: 1000, finalPrice: 1000, totalPrice: 1000, taxAmount: 0 },
      ],
    });
    fixture.detectChanges();

    component.onPrimaryConfirm();

    expect(update).toHaveBeenCalledTimes(1);
    const items = update.calls.mostRecent().args[1].items;
    expect(items[0].notes).toBe('con cebolla\nsin tomate');
    expect(items[0].description).toBeNull();
    expect(items[1].notes).toBe('');
  });

  it('omits synthetic custom cart ids from the editor request for a reopened shipping draft', () => {
    const { state, update } = prepareShippingEdit();
    fixture.componentRef.setInput('cartState', {
      ...state,
      items: [
        { itemType: 'custom', product: { id: 'custom-82002fa7', name: 'Servicio QA' },
          quantity: 1, unitPrice: 1000, finalPrice: 1000, totalPrice: 1000, taxAmount: 0 },
        { itemType: 'product', product: { id: '7', name: 'Producto real' },
          quantity: 1, unitPrice: 1000, finalPrice: 1000, totalPrice: 1000, taxAmount: 0 },
      ],
    });
    fixture.detectChanges();

    component.onPrimaryConfirm();

    expect(update).toHaveBeenCalledTimes(1);
    const items = update.calls.mostRecent().args[1].items;
    expect(items[0].item_type).toBe('custom');
    expect(items[0].product_id).toBeUndefined();
    expect(items[1].product_id).toBe(7);
  });

  it('no guarda un borrador de envío como venta de mostrador cuando falta el método', () => {
    const saveDraft = jasmine.createSpy('saveDraft');
    const warning = jasmine.createSpy('warning');
    Object.assign(TestBed.inject(PosPaymentService), { saveDraft });
    Object.assign(TestBed.inject(ToastService), { warning });
    fixture.componentRef.setInput('cartState', {
      items: [{ product: { id: '7', name: 'Producto' }, quantity: 1,
        unitPrice: 1000, finalPrice: 1000, totalPrice: 1000, taxAmount: 0 }],
      customer: { id: 99, first_name: 'Cliente' }, summary: { total: 1000 },
      appliedDiscounts: [],
    });
    component.entregaChoice.set('enviar');
    fixture.detectChanges();
    wireStubs();
    const ship = (component as any).shippingStep() as ShippingStub;
    ship.shippingContext.set(null);
    component.currentStep.set(component.stepKeys().indexOf('entrega'));
    fixture.detectChanges();

    expect(component.draftDeliveryBlocked()).toBeTrue();
    component.onSaveDraft();
    expect(saveDraft).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith(jasmine.stringMatching(/método de envío/));
    // pos-envio-flujo — el método se elige en «Pedido».
    expect(component.currentStepKey()).toBe('entrega');
    expect(component.submittingDraft()).toBeFalse();
  });

  for (const previousStatus of ['cleaning', 'available'] as const) {
    it(`al guardar borrador sobre mesa ${previousStatus} avisa solo si venía de limpieza`, () => {
      const warning = jasmine.createSpy('warning');
      const opened = {
        previous_table_status: previousStatus,
        session: { id: 108, order_id: 1125, table_id: 15 },
        order: { id: 1125, state: 'draft', grand_total: 0 },
      };
      const openTableSession = jasmine.createSpy('openTableSession').and.returnValue(of(opened));
      Object.assign(TestBed.inject(PosRestaurantIntegrationService), { openTableSession });
      Object.assign(TestBed.inject(ToastService), { warning });
      const append = spyOn<any>(component, 'appendToTableAndFire').and.stub();
      const state = { items: [{ product: { id: '302' }, quantity: 1 }] } as any;

      (component as any).openPickedTableThenAppend(15, state);

      expect(openTableSession).toHaveBeenCalledTimes(1);
      expect(append).toHaveBeenCalledOnceWith(state, opened.session);
      if (previousStatus === 'cleaning') {
        expect(warning).toHaveBeenCalledOnceWith(
          ERROR_MESSAGES['TABLE_REOPENED_FROM_CLEANING_001'],
          undefined,
          5000,
        );
      } else {
        expect(warning).not.toHaveBeenCalled();
      }
    });
  }

  /**
   * B12 — la sesión de mesa cacheada (`currentTableSession`) puede sobrevivir
   * a una venta ya cobrada/guardada (ver `pos.component.ts` `onStartNewSale` /
   * `onCreateOrderConfirmed`). Reusarla a ciegas revienta
   * `addItemsToTableSession` con `TABLE_SESSION_ORDER_NOT_DRAFT`. `onSaveDraft`
   * debe refrescarla contra el servidor antes de reusarla.
   */
  it('B12 — sesión de mesa cacheada aún en draft: se refresca y se reusa', () => {
    restaurantMode.set(true);
    (integrationMock as any).currentTableSession = () => ({
      id: 77,
      order_id: 900,
      table_id: 15,
    });
    const freshSession = {
      id: 77,
      order_id: 900,
      table_id: 15,
      closed_at: null,
      order: { id: 900, state: 'draft' },
    };
    const refreshTableSession = jasmine
      .createSpy('refreshTableSession')
      .and.returnValue(of(freshSession));
    const clearTableSession = jasmine.createSpy('clearTableSession');
    Object.assign(TestBed.inject(PosRestaurantIntegrationService), {
      refreshTableSession,
      clearTableSession,
    });
    const append = spyOn<any>(component, 'appendToTableAndFire').and.stub();
    fixture.componentRef.setInput('cartState', {
      items: [{ product: { id: '900' }, quantity: 1 }],
    });
    fixture.detectChanges();

    component.onSaveDraft();

    expect(refreshTableSession).toHaveBeenCalledOnceWith(77);
    expect(append).toHaveBeenCalledOnceWith(component.cartState() as any, freshSession);
    expect(clearTableSession).not.toHaveBeenCalled();
  });

  it('«Cambiar mesa»: guarda en la mesa que se ve, no en la cuenta abierta de la anterior', () => {
    restaurantMode.set(true);
    (integrationMock as any).currentTableSession = () => ({ id: 77, order_id: 900, table_id: 15 });
    const refreshTableSession = jasmine.createSpy('refreshTableSession');
    Object.assign(TestBed.inject(PosRestaurantIntegrationService), { refreshTableSession });
    spyOn(component, 'checkoutTableId').and.returnValue(22);
    const open = spyOn<any>(component, 'openPickedTableThenAppend').and.stub();
    fixture.componentRef.setInput('cartState', { items: [{ product: { id: '900' }, quantity: 1 }] });

    component.onSaveDraft();

    expect(refreshTableSession).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledOnceWith(22, component.cartState() as any);
  });

  it('B12 — sesión de mesa cacheada con orden ya no draft: se descarta y sigue el flujo normal', () => {
    restaurantMode.set(true);
    (integrationMock as any).currentTableSession = () => ({
      id: 78,
      order_id: 901,
      table_id: 16,
    });
    const staleSession = {
      id: 78,
      order_id: 901,
      table_id: 16,
      closed_at: null,
      // La venta anterior ya cobró/cerró esta orden: ya no es draft.
      order: { id: 901, state: 'completed' },
    };
    const refreshTableSession = jasmine
      .createSpy('refreshTableSession')
      .and.returnValue(of(staleSession));
    const clearTableSession = jasmine.createSpy('clearTableSession');
    Object.assign(TestBed.inject(PosRestaurantIntegrationService), {
      refreshTableSession,
      clearTableSession,
    });
    const append = spyOn<any>(component, 'appendToTableAndFire').and.stub();
    const createRetail = spyOn<any>(component, 'createRetailDraft').and.stub();
    fixture.componentRef.setInput('cartState', {
      items: [{ product: { id: '901' }, quantity: 1 }],
    });
    fixture.detectChanges();

    component.onSaveDraft();

    expect(refreshTableSession).toHaveBeenCalledOnceWith(78);
    expect(clearTableSession).toHaveBeenCalledTimes(1);
    expect(append).not.toHaveBeenCalled();
    expect(createRetail).toHaveBeenCalledOnceWith(component.cartState() as any);
  });

  it('la confirmación del borrador usa el snapshot completo releído, no solo el id', () => {
    const persisted = {
      id: 1132,
      order_number: 'T-1132',
      customer_alias: 'Mesa de Ana',
      subtotal_amount: '38000',
      tax_amount: '0',
      grand_total: '38000',
      order_items: [{ id: 1, product_name: 'Coca-Cola 400ml', quantity: 1 }],
    };
    const getOrderById = jasmine.createSpy('getOrderById').and.returnValue(of(persisted));
    Object.assign(TestBed.inject(StoreOrdersService), { getOrderById });
    const finish = spyOn<any>(component, 'finishDraft').and.stub();

    (component as any).finishPersistedDraft(1132, [1], false, { id: 1132 });

    expect(getOrderById).toHaveBeenCalledOnceWith('1132');
    expect(finish).toHaveBeenCalledOnceWith(persisted, [1], false);
  });

  it('visitar Envío y Actualizar omite todas las claves y conserva el total original', () => {
    const { update } = prepareShippingEdit();
    expect(component.totalToPay()).toBe(13500.5);
    component.currentStep.set(component.stepKeys().indexOf('envio'));
    fixture.detectChanges();
    component.attemptNextStep();
    expect(component.currentStepKey()).toBe('cobro');
    component.onPrimaryConfirm();
    expect(update).toHaveBeenCalledTimes(1);
    const payload = update.calls.mostRecent().args[1];
    for (const key of ['delivery_type', 'shipping_address_id', 'shipping_method_id', 'shipping_rate_id', 'shipping_cost']) {
      expect(Object.prototype.hasOwnProperty.call(payload, key)).withContext(key).toBeFalse();
    }
  });

  it('solo una edición explícita envía método, dirección, tarifa y costo', () => {
    const { update, ship } = prepareShippingEdit();
    ship.hasShippingChanges.set(true);
    component.onPrimaryConfirm();
    expect(update.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      delivery_type: 'home_delivery', shipping_method_id: 1,
      shipping_address_id: 1, shipping_rate_id: 2, shipping_cost: 100,
    }));
    expect(component.totalToPay()).toBe(1100);
  });

  it('editor envía el precio manual separado del bruto y conserva la tarifa fiscal', () => {
    const { update, ship } = prepareShippingEdit();
    ship.hasShippingChanges.set(true);
    ship.shippingContext.set({
      deliveryType: 'home_delivery', shippingMethodId: 1,
      shippingAddressId: 1, shippingRateId: 2, shippingCost: 11900,
      manualCostOverride: true, manualShippingPrice: 10000,
    });
    component.onPrimaryConfirm();
    expect(update.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      shipping_rate_id: 2, shipping_cost: 11900, manual_shipping_price: 10000,
    }));
  });

  it('editor conserva el precio manual cero para pickup sin dirección ni tarifa', () => {
    const { update, ship } = prepareShippingEdit();
    ship.hasShippingChanges.set(true);
    ship.shippingContext.set({
      deliveryType: 'pickup', shippingMethodId: 3,
      shippingAddressId: null, shippingRateId: null, shippingCost: 0,
      manualCostOverride: true, manualShippingPrice: 0,
    });

    component.onPrimaryConfirm();

    const payload = update.calls.mostRecent().args[1];
    expect(payload).toEqual(jasmine.objectContaining({
      delivery_type: 'pickup', shipping_method_id: 3,
      shipping_cost: 0, manual_shipping_price: 0,
    }));
    expect(payload.shipping_rate_id).toBeUndefined();
    expect(payload.shipping_address_id).toBeUndefined();
  });

  it('muestra la propina una sola vez en el resumen sin alterar la base del cobro', () => {
    fixture.componentRef.setInput('cartState', {
      customer: { id: 99, first_name: 'Ana' },
      items: [{ id: 1, product: { name: 'Producto' } }],
      summary: { total: 11900, subtotal: 10000, taxAmount: 1900 },
    });
    fixture.detectChanges();
    const pay = fixture.debugElement.query(By.directive(PaymentStub)).componentInstance as PaymentStub;
    pay.tipAmount.set(1190);
    fixture.detectChanges();
    expect(component.totalToPay()).toBe(13090);
    expect(component.deliveryAmount()).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('Propina');
  });

  for (const [choice, deliveryType] of [
    ['llevar', 'direct_delivery'],
    ['mesa', 'dine_in'],
  ] as const) {
    it(`edición explícita de ${choice} estampa ${deliveryType} sin flete`, () => {
      const { update } = prepareShippingEdit();
      component.entregaChoice.set(choice);
      fixture.detectChanges();
      component.onPrimaryConfirm();
      expect(update.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
        delivery_type: deliveryType, shipping_cost: 0,
      }));
    });
  }

  it('reabre direct_delivery sin flete como Para llevar y pickup real como Enviar', () => {
    const context = {
      deliveryType: 'direct_delivery', shippingMethodId: null, shippingCost: 0,
    };
    expect(deliveryTypeToEntregaChoice(context as any)).toBe('llevar');
    expect(deliveryTypeToEntregaChoice({ ...context, deliveryType: 'pickup', shippingMethodId: 7 } as any)).toBe('enviar');
  });

  it('preserva pickup histórico sin método al editar sin tocar Envío', () => {
    const { state, ship } = prepareShippingEdit();
    component.entregaChoice.set('enviar');
    ship.shippingContext.set(null);
    ship.editorValidationError.set('Selecciona un método de envío');
    const result = (component as any).buildEditorShippingPayload({
      ...state,
      shippingContext: {
        ...state.shippingContext, deliveryType: 'pickup',
        shippingAddressId: null, shippingMethodId: null, shippingRateId: null, shippingCost: null,
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.payload).toEqual({});
  });

  it('autoimprime Para llevar con opt-in de mostrador sin cambiar pickup real', () => {
    const context = { printDispatchTicketEnabled: true, printDispatchTicketAuto: true, counterEnabled: true };
    expect(shouldAutoPrintDispatchTicket('automatic', { ...context, deliveryType: 'direct_delivery' })).toBeTrue();
    expect(shouldAutoPrintDispatchTicket('automatic', { ...context, deliveryType: 'pickup' })).toBeTrue();
    expect(shouldAutoPrintDispatchTicket('automatic', { ...context, deliveryType: 'dine_in' })).toBeFalse();
  });

  for (const message of ['Espera a que termine el cálculo del envío', 'Selecciona una dirección del nuevo cliente', 'Guarda la dirección en la ficha del cliente']) {
    it(`bloquea el PUT sin fallback cuando: ${message}`, () => {
      const { update, error, ship } = prepareShippingEdit();
      ship.hasShippingChanges.set(true);
      ship.editorValidationError.set(message);
      component.onPrimaryConfirm();
      expect(update).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(message);
      expect(component.currentStepKey()).toBe('envio');
    });
  }

  it('no permite heredar la dirección del antiguo cliente cambiando a pickup', () => {
    const { update, error, state } = prepareShippingEdit();
    fixture.componentRef.setInput('cartState', { ...state, customer: { id: 100, first_name: 'Otro' } });
    component.entregaChoice.set('llevar');
    fixture.detectChanges();
    component.onPrimaryConfirm();
    expect(update).not.toHaveBeenCalled();
    expect(error.calls.mostRecent().args[0]).toContain('Cambiaste el cliente');
  });

  it('deja avanzar y preservar envío no reconstruible aunque canConfirm sea false', () => {
    const { update, ship } = prepareShippingEdit();
    ship.canConfirm.set(false);
    ship.preservationWarning.set('Método original inactivo; envío conservado');
    component.currentStep.set(component.stepKeys().indexOf('envio'));
    component.attemptNextStep();
    expect(component.currentStepKey()).toBe('cobro');
    component.onPrimaryConfirm();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.calls.mostRecent().args[1].shipping_method_id).toBeUndefined();
  });

});

describe('PaymentCollectorComponent.handleEnter — CP-pos-checkout-enter-focus', () => {
  let fixture: ComponentFixture<PaymentCollectorComponent>;
  let component: PaymentCollectorComponent;

  const cashMethod = (overrides: Partial<PaymentMethod> = {}): PaymentMethod => ({
    id: '1',
    type: 'cash',
    name: 'Efectivo',
    icon: 'banknote',
    enabled: true,
    ...overrides,
  });

  beforeEach(async () => {
    TestBed.configureTestingModule({
      imports: [PaymentCollectorComponent],
      providers: [
        { provide: PaymentMethodsCatalogService, useValue: { getEnabledMethods: () => of([]) } },
        {
          provide: CurrencyFormatService,
          useValue: { currencySymbol: signal('$'), loadCurrency: () => {} },
        },
      ],
    });

    TestBed.overrideComponent(PaymentCollectorComponent, {
      set: {
        imports: [
          ReactiveFormsModule,
          NgTemplateOutlet,
          IconStub,
          CurrencyStubPipe,
          CurrencyInputStub,
          WompiFieldsStub,
          CreditFieldsStub,
          StepsLineStub,
        ],
      },
    });

    await TestBed.compileComponents();
    fixture = TestBed.createComponent(PaymentCollectorComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('amount', 50000);
    fixture.componentRef.setInput('layout', 'stepped');
    fixture.componentRef.setInput('autoLoad', false);
    fixture.detectChanges();
  });

  it('confirma el monto con defaults (efectivo) sin duplicar submit', () => {
    component.selectMethod(cashMethod());
    fixture.detectChanges();
    // Método elegido → el collector ya está en el sub-paso Monto.
    expect(component.subStep()).toBe(component.montoIndex());
    // Defaults: el efectivo se siembra con el total sin tipear nada.
    expect(component.canConfirmAmount()).toBeTrue();

    const submit = spyOn(component.submit, 'emit');
    const confirmed = spyOn(component.amountConfirmed, 'emit');
    component.handleEnter();

    expect(component.amountCollapsed()).toBeTrue();
    expect(confirmed).toHaveBeenCalledTimes(1);
    // La confirmación de monto NO es un submit: el shell cobra tras el colapso.
    expect(submit).not.toHaveBeenCalled();
  });
});

/**
 * F4-R1, F4-R11 (R2, R5 · item 6): plan notice on top of the POS checkout.
 * Differential: with a plan that includes emission the checkout renders
 * exactly what it rendered before F4 (same markup as a store without the POS
 * electronic document, where F4 adds nothing); without emission the notice
 * sits on top and the checkout below it is unchanged.
 */
describe('PosCheckoutShellComponent — aviso de plan en el cobro (F4)', () => {
  @Component({ selector: 'app-pos-holder-warning', standalone: true, template: '' })
  class HolderWarningStub {
    readonly inline = input(false);
    readonly customerId = input<number | null>(null);
    readonly revision = input<number>(0);
  }

  const areas = signal<string[]>([]);
  const autoEmit = signal(false);
  const emission = signal<boolean | null>(true);

  function render(): HTMLElement {
    const fixture = TestBed.createComponent(PosCheckoutShellComponent);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('mode', 'create-payment');
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  /** The checkout markup without the notice (the part F4 must not change). */
  function checkoutMarkup(host: HTMLElement): string {
    const shell = host.querySelector('.checkout-shell')!.cloneNode(true) as HTMLElement;
    shell.querySelectorAll('app-fiscal-module-notice').forEach((node) => node.remove());
    return shell.innerHTML.replace(/<!--[\s\S]*?-->/g, '');
  }

  beforeEach(async () => {
    areas.set([]);
    autoEmit.set(false);
    emission.set(true);
    TestBed.configureTestingModule({
      imports: [PosCheckoutShellComponent],
      providers: [
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge: () => Promise.resolve(), recoverLostCharge: () => <T>(charge$: T) => charge$ } },
        // pos-envio-flujo — métodos de envío de la lista de «Pedido».
        { provide: PosShippingService, useValue: { getShippingMethods: () => of(shippingMethodsMock) } },
        provideRouter([]),
        {
          provide: AuthFacade,
          useValue: {
            activeFiscalAreas: areas,
            isHospitality: signal(false),
            isRestaurant: signal(false),
            userPermissions: signal([]),
          },
        },
        {
          provide: StoreSettingsFacade,
          useValue: {
            pos: () => null,
            checkout: () => null,
            settings: () => ({ invoicing: { pos: { auto_emit: autoEmit() } } }),
          },
        },
        {
          provide: AccessGateService,
          useValue: { planSwitch: (key: string) => (key === 'electronic_emission_enabled' ? emission() : null) },
        },
        { provide: PlanPaywallService, useValue: { goToPlans: () => {} } },
        { provide: PosCartService, useValue: { couponChecking: () => false, couponBlocksCharge: () => false } },
        { provide: PosPaymentService, useValue: {} },
        // QUI-1284 — el real inyecta HttpClient; aquí la función está apagada.
        { provide: PosSellerCodeService, useValue: { ready: () => true, payload: () => ({}), clear: () => {} } },
        {
          provide: PosRestaurantIntegrationService,
          useValue: { isRestaurantMode: () => false, currentTableSession: () => null, hasOpenTableSession: () => false },
        },
        { provide: StoreOrdersService, useValue: { getOrderById: (id: string) => of({ id: Number(id) }) } },
        { provide: ToastService, useValue: {} },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => {}, format: (n: number) => '$' + n } },
        { provide: KitchenTicketPrintService, useValue: { printAfterFire: () => {} } },
        { provide: LodgingReservationsService, useValue: {} },
        {
          provide: PosScheduledOrderService,
          useValue: {
            enabled: signal(false),
            schedule: signal(null),
            active: signal(false),
            hasSlot: signal(false),
            showValidation: signal(false),
            clear: () => {},
            reset: () => {},
            activate: () => {},
          },
        },
        {
          provide: PosWithholdingCertificateService,
          useValue: { pendingFile: signal(null), finishSale: () => {}, clearPending: () => {} },
        },
        { provide: MenuFilterService, useValue: { industryAllowsModule: () => true } },
      ],
    });
    TestBed.overrideComponent(PosCheckoutShellComponent, {
      set: {
        imports: [
          ModalStub,
          StepsLineStub,
          IconStub,
          SpinnerStub,
          EntregaStub,
          SellerCodeFieldStub,
          PaymentStub,
          ShippingStub,
          CustomerSelectorStub,
          CustomerQuickEditStub,
          AddressStub,
          ScheduledOrderPickerStub,
          WithholdingCertificateNoticeStub,
          ShippingQuoteNoticeStub,
          NgTemplateOutlet,
          CurrencyStubPipe,
          HolderWarningStub,
          FiscalModuleNoticeComponent,
        ],
      },
    });
    await TestBed.compileComponents();
  });

  it('diferencial: con plan con emisión (o sin definir) el cobro no pinta nada nuevo', () => {
    areas.set(['invoicing']);
    autoEmit.set(true);
    emission.set(true);
    const withEmission = render();
    // F4 adds only an empty `app-fiscal-module-notice` host (display: contents).
    const hostEl = withEmission.querySelector('app-fiscal-module-notice') as HTMLElement;
    expect(hostEl.children.length).toBe(0);
    expect(getComputedStyle(hostEl).display).toBe('contents');
    const baseMarkup = checkoutMarkup(withEmission);
    expect(withEmission.querySelector('.checkout-progress')).not.toBeNull();

    emission.set(null);
    const undefinedPlan = render();
    expect(undefinedPlan.querySelector('[data-testid="fiscal-module-notice"]')).toBeNull();
    expect(checkoutMarkup(undefinedPlan)).toBe(baseMarkup);
  });

  it('plan sin emisión: el aviso va arriba del cobro y el cobro no cambia', () => {
    areas.set(['invoicing']);
    autoEmit.set(true);
    const baseMarkup = checkoutMarkup(render());
    emission.set(false);
    const host = render();
    const notice = host.querySelector('[data-testid="fiscal-module-notice"]') as HTMLElement;
    expect(notice).not.toBeNull();
    expect(notice.textContent).toContain('Tu plan no tiene facturación electrónica');
    expect(notice.textContent).toContain('Tus ventas se registran normal, pero sin documento electrónico.');
    expect(notice.textContent).toContain(FISCAL_NOTICE_NEUTRAL_LINE);
    expect(notice.textContent).toContain('Ver planes y mejorar');
    expect(FISCAL_NOTICE_COPY.pos.title).toBe('Tu plan no tiene facturación electrónica');
    // On top: before the progress bar and the stepper.
    const progress = host.querySelector('.checkout-progress')!;
    expect(notice.compareDocumentPosition(progress) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Totals, buttons and steps identical to the checkout with emission.
    expect(checkoutMarkup(host)).toBe(baseMarkup);
    // Never dismissible (R2, R8).
    expect(notice.textContent).not.toContain('Ahora no');
    expect(notice.querySelectorAll('button').length).toBe(1);
  });

  it('sin documento electrónico POS configurado no hay aviso aunque el plan no tenga emisión', () => {
    emission.set(false);
    areas.set(['invoicing']);
    autoEmit.set(false);
    expect(render().querySelector('[data-testid="fiscal-module-notice"]')).toBeNull();
  });
});

/**
 * R7/R8 — the three-Enter sale end to end inside the checkout: the shell with
 * the REAL Cobro step and the REAL payment collector (only the HTTP-backed
 * services are doubles). It proves that the defaults the cashier never touches
 * (Efectivo preselected once the methods load, amount = total) really publish
 * an enabled «Cobrar» and make the sale eligible, and that Enter 2 + Enter 3
 * charge exactly once. A regression in the collector or the step (like the
 * NG0950 of #1818) breaks this spec instead of passing behind stubs.
 */
describe('PosCheckoutShellComponent — venta rápida con el Cobro real (R7/R8)', () => {
  const cash: PaymentMethod = {
    id: '1',
    type: PaymentMethodType.CASH,
    name: 'Efectivo',
    icon: 'cash',
    enabled: true,
  };
  const currencyMock = {
    format: (amount: number | string | null | undefined) =>
      `$${(Number(amount) || 0).toLocaleString('es-CO')}`,
    loadCurrency: () => Promise.resolve(null),
    currencySymbol: signal('$'),
    currencyDecimals: signal(0),
    currencyFormatStyle: signal('dot_comma'),
    currentCurrency: signal({
      code: 'COP',
      symbol: '$',
      decimal_places: 0,
      position: 'before',
      format_style: 'dot_comma',
    }),
    resolution: signal('resolved'),
  };

  let fixture: ComponentFixture<PosCheckoutShellComponent>;
  let component: PosCheckoutShellComponent;
  let methods$: Subject<PaymentMethod[]>;
  let sale: jasmine.Spy;
  /** POS settings load after the panel mounts, as in the app. */
  let posSettings: WritableSignal<Record<string, unknown> | null>;

  beforeEach(async () => {
    posSettings = signal(null);
    methods$ = new Subject<PaymentMethod[]>();
    // The sale request stays in flight: the step keeps processing.
    sale = jasmine.createSpy('processSaleWithPayment').and.returnValue(new Subject());
    TestBed.configureTestingModule({
      imports: [PosCheckoutShellComponent],
      providers: [
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge: () => Promise.resolve(), recoverLostCharge: () => <T>(charge$: T) => charge$ } },
        // pos-envio-flujo — métodos de envío de la lista de «Pedido».
        { provide: PosShippingService, useValue: { getShippingMethods: () => of(shippingMethodsMock) } },
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: AuthFacade,
          useValue: { activeFiscalAreas: signal([]), isHospitality: signal(false), isRestaurant: signal(false), userPermissions: signal([]) },
        },
        {
          provide: StoreSettingsFacade,
          useValue: {
            pos: () => posSettings(),
            checkout: () => null,
            settings: () => null,
            // Store without tips (the facade never yields null).
            tipPolicy: signal({ manualEnabled: false, suggested: null }),
          },
        },
        { provide: PosCartService, useValue: { couponChecking: () => false, couponBlocksCharge: () => false } },
        {
          provide: PosPaymentService,
          useValue: { getPaymentMethods: () => methods$, processSaleWithPayment: sale },
        },
        {
          provide: PosRestaurantIntegrationService,
          useValue: { isRestaurantMode: () => false, currentTableSession: () => null, hasOpenTableSession: () => false },
        },
        { provide: StoreOrdersService, useValue: { getOrderById: (id: string) => of({ id: Number(id) }) } },
        {
          provide: ToastService,
          useValue: { warning: () => {}, info: () => {}, error: () => {}, success: () => {}, show: () => {} },
        },
        { provide: CurrencyFormatService, useValue: currencyMock },
        { provide: KitchenTicketPrintService, useValue: { printAfterFire: () => {} } },
        { provide: LodgingReservationsService, useValue: {} },
        {
          provide: PosScheduledOrderService,
          useValue: {
            enabled: signal(false),
            schedule: signal(null),
            active: signal(false),
            hasSlot: signal(false),
            showValidation: signal(false),
            selectedDay: signal(null),
            selectedStart: signal(null),
            clear: () => {},
            reset: () => {},
            activate: () => {},
          },
        },
        {
          provide: PosWithholdingCertificateService,
          useValue: { pendingFile: signal(null), finishSale: () => {}, clearPending: () => {} },
        },
        { provide: MenuFilterService, useValue: { industryAllowsModule: () => true } },
        { provide: PaymentMethodsCatalogService, useValue: { getEnabledMethods: () => of([cash]) } },
        { provide: PosWalletService, useValue: {} },
        { provide: PosCashRegisterService, useValue: { getActiveSessionSnapshot: () => null } },
        { provide: SerialNumbersService, useValue: {} },
        { provide: WompiService, useValue: {} },
      ],
    });
    TestBed.overrideComponent(PosCheckoutShellComponent, {
      set: {
        imports: [
          ModalStub,
          StepsLineStub,
          IconStub,
          SpinnerStub,
          EntregaStub,
          SellerCodeFieldStub,
          PosPaymentStepComponent,
          ShippingStub,
          CustomerSelectorStub,
          CustomerQuickEditStub,
          AddressStub,
          ScheduledOrderPickerStub,
          WithholdingCertificateNoticeStub,
          ShippingQuoteNoticeStub,
          NgTemplateOutlet,
          CurrencyStubPipe,
        ],
      },
    });
    // The step's own collector block, verbatim from pos-payment-step.component.html;
    // its modals (serials, register, deposits) do not take part in a cash sale.
    TestBed.overrideComponent(PosPaymentStepComponent, {
      set: {
        imports: [PaymentCollectorComponent],
        template: `
          <app-payment-collector
            context="pos"
            [layout]="'flat'"
            variant="pos-flat"
            [allowPartial]="partialAllowed()"
            [amount]="effectiveAmount()"
            [tipBase]="tipBase()"
            [paymentMethods]="paymentMethods()"
            [autoLoad]="false"
            [isProcessing]="isProcessing()"
            [initialMode]="defaultPaymentForm()"
            [showKeypad]="showOnscreenKeypad()"
            [customer]="collectorCustomer()"
            [requireCustomer]="!isAnonymous() && !isAlias()"
            [walletInfo]="collectorWalletInfo()"
            [tipPolicy]="tipPolicy()"
            [allowMultiTender]="true"
            [allowNoCharge]="allowNoCharge()"
            [allowZeroPayment]="allowZeroPayment()"
            [paymentResetKey]="paymentResetKey()"
            (submit)="onCollectorSubmit($event)"
            (methodSelected)="onCollectorMethodSelected($event)"
            (requestCustomer)="requestCustomer.emit()"
            (walletLookup)="onWalletLookup($event)"
            (amountConfirmed)="onCollectorAmountConfirmed()"
          ></app-payment-collector>
        `,
      },
    });
    await TestBed.compileComponents();

    fixture = TestBed.createComponent(PosCheckoutShellComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('mode', 'create-payment');
    const now = new Date('2026-12-09T12:00:00.000Z');
    fixture.componentRef.setInput('cartState', {
      items: [{ product: { id: '7', name: 'Coca Cola 400 ml' }, quantity: 1,
        unitPrice: 25000, finalPrice: 25000, totalPrice: 25000, taxAmount: 0 }],
      customer: null, notes: '', internalNotes: '', appliedDiscounts: [], pendingBookings: [],
      summary: { subtotal: 25000, taxAmount: 0, discountAmount: 0, total: 25000 },
      createdAt: now, updatedAt: now, linkedOrderId: null, linkedOrderNumber: null,
    });
    fixture.detectChanges();
    // `viewChild(RealClass)` does not match the Pedido/Envío doubles: publish
    // them in their slots (the Cobro step is the real one and binds itself).
    const entrega = fixture.debugElement.query(By.directive(EntregaStub)).componentInstance;
    Object.defineProperty(component, 'entregaStep', { value: signal(entrega), configurable: true });
    const shipping = TestBed.runInInjectionContext(() => new ShippingStub());
    Object.defineProperty(component, 'shippingStep', { value: signal(shipping), configurable: true });
    posSettings.set({ allow_anonymous_sales: true, anonymous_sales_as_default: true });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    // rafael-bugs: nada viene elegido; la venta rápida empieza cuando el
    // cajero elige «Para llevar» y «Consumidor final».
    expect(component.currentStepKey()).toBe('entrega');
    await cashierChoosesQuickSale();
  });

  /** Clic en «Para llevar» y en «Consumidor final» (elección explícita). */
  const cashierChoosesQuickSale = async (): Promise<void> => {
    component.entregaPicked.set(true);
    fixture.detectChanges();
    expect(component.currentStepKey()).toBe('cliente');
    component.onSelectSaleMode('anonymous');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    cashierSeesPanel(component);
  };

  // The step stores the default register id on its first cash sale.
  afterEach(() => localStorage.removeItem('pos_register_id'));

  /** Enter on the checkout panel, as the shell's keydown listener receives it. */
  const pressEnter = async (): Promise<void> => {
    const panel = fixture.nativeElement.querySelector('.checkout-shell') ?? fixture.nativeElement;
    const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, bubbles: true });
    Object.defineProperty(event, 'target', { value: panel });
    component.onShellKeydown(event);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };

  /** The payment methods arrive (the step's own load). */
  const methodsArrive = async (): Promise<void> => {
    methods$.next([cash]);
    methods$.complete();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };

  it('elegidos Para llevar y Consumidor final, el Cobro real deja «Cobrar» habilitado y Enter 2 + Enter 3 cobran una sola vez', async () => {
    await methodsArrive();

    const pay = fixture.debugElement.query(By.directive(PosPaymentStepComponent))
      .componentInstance as PosPaymentStepComponent;
    expect(component.currentStepKey()).toBe('cobro');
    expect(pay.selectedMethodType()).toBe('cash');
    expect(component.paymentCta()?.kind).toBe('pay');
    expect(component.paymentCta()?.disabled).toBeFalse();
    expect(component.quickSaleEligible()).toBeTrue();

    await pressEnter(); // Enter 2: arma y muestra lo que cobrará
    expect(component.footerHint()).toContain('Efectivo');
    expect(component.footerHint()).toContain('Pulsa Enter para cobrar');
    expect(sale).not.toHaveBeenCalled();

    await pressEnter(); // Enter 3: cobra
    await new Promise((resolve) => setTimeout(resolve, 800)); // colapso del monto
    fixture.detectChanges();
    expect(sale).toHaveBeenCalledTimes(1);
    const [cart, request] = sale.calls.mostRecent().args;
    expect(cart.summary.total).toBe(25000);
    expect(request.amount_received ?? request.amount).toBe(25000);

    // Más Enter mientras la venta está en curso no crean otra.
    await pressEnter();
    await pressEnter();
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(sale).toHaveBeenCalledTimes(1);
  });

  it('Enter 2 mientras cargan los métodos arma sin error; al llegar, Enter 3 cobra una vez', async () => {
    expect(component.quickSaleEligible()).toBeFalse();
    expect(component.quickSalePreparing()).toBeTrue();

    await pressEnter(); // Enter 2 antes de los métodos
    expect(component.quickSaleArmed()).toBeTrue();
    expect(component.footerHint()).toBe('Cargando métodos de pago…');

    await methodsArrive();
    expect(component.quickSaleEligible()).toBeTrue();
    expect(component.footerHint()).toContain('Pulsa Enter para cobrar');

    await pressEnter(); // Enter 3
    await new Promise((resolve) => setTimeout(resolve, 800));
    fixture.detectChanges();
    expect(sale).toHaveBeenCalledTimes(1);
  });

  // ADENDA 7 — causa raíz: tras una venta, `resetState()` deja
  // `autoAdvancePending` en true; al reabrir, el effect S1 («aterrizar en la
  // primera sección incompleta») corre antes que el de apertura, y
  // `initializeCheckoutFlow()` vuelve a `currentStep = 0` sin cambiar ninguna
  // señal que S1 lea: la 2.ª venta se quedaba en «Pedido» y el Enter caía en
  // el radio enfocado (clic nativo) en vez de armar la venta rápida.
  it('ADENDA 7: la siguiente venta también abre en Cobro y Enter 2 + Enter 3 cobran una sola vez', async () => {
    await methodsArrive();
    expect(component.currentStepKey()).toBe('cobro');

    // Venta 1 terminada: el POS vacía el carrito y cierra el modal. El Cobro
    // se vuelve a montar y pide sus métodos otra vez (nueva carga).
    methods$ = new Subject<PaymentMethod[]>();
    component.onCheckoutCompleted({ order: { id: 1 } });
    const empty = new Date('2026-12-09T12:05:00.000Z');
    fixture.componentRef.setInput('cartState', {
      items: [], customer: null, notes: '', internalNotes: '', appliedDiscounts: [], pendingBookings: [],
      summary: { subtotal: 0, taxAmount: 0, discountAmount: 0, total: 0 },
      createdAt: empty, updatedAt: empty, linkedOrderId: null, linkedOrderNumber: null,
    });
    fixture.detectChanges();
    fixture.componentRef.setInput('isOpen', false);
    fixture.detectChanges();
    await fixture.whenStable();

    // Venta 2: otro carrito y Enter 1 abre el checkout.
    const second = new Date('2026-12-09T12:06:00.000Z');
    fixture.componentRef.setInput('cartState', {
      items: [{ product: { id: '8', name: 'Pan' }, quantity: 1,
        unitPrice: 3000, finalPrice: 3000, totalPrice: 3000, taxAmount: 0 }],
      customer: null, notes: '', internalNotes: '', appliedDiscounts: [], pendingBookings: [],
      summary: { subtotal: 3000, taxAmount: 0, discountAmount: 0, total: 3000 },
      createdAt: second, updatedAt: second, linkedOrderId: null, linkedOrderNumber: null,
    });
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    // La venta 2 también abre sin nada elegido.
    expect(component.currentStepKey()).toBe('entrega');
    expect(component.entregaPicked()).toBeFalse();
    expect(component.clientePicked()).toBeFalse();
    await cashierChoosesQuickSale();
    await methodsArrive();

    expect(component.currentStepKey()).toBe('cobro');
    expect(component.quickSaleEligible()).toBeTrue();

    await pressEnter(); // Enter 2: arma
    expect(sale).not.toHaveBeenCalled();
    await pressEnter(); // Enter 3: cobra
    await new Promise((resolve) => setTimeout(resolve, 800));
    fixture.detectChanges();
    expect(sale).toHaveBeenCalledTimes(1);
    expect(sale.calls.mostRecent().args[0].summary.total).toBe(3000);

    // Enter mantenido (auto-repeat) o más Enter con la venta en curso: ninguna otra.
    const panel = fixture.nativeElement.querySelector('.checkout-shell') ?? fixture.nativeElement;
    const held = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, cancelable: true, bubbles: true });
    Object.defineProperty(held, 'target', { value: panel });
    component.onShellKeydown(held);
    await pressEnter();
    await pressEnter();
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(sale).toHaveBeenCalledTimes(1);
  });

  it('V19: contado en una tienda sin código de vendedor, el clic pegado a «Consumidor final» no cobra; el siguiente cobra una vez', async () => {
    await methodsArrive();
    component.editSection(1);
    fixture.detectChanges();
    let now = performance.now() + 60_000;
    spyOn(performance, 'now').and.callFake(() => now);
    component.onSelectSaleMode('anonymous');
    fixture.detectChanges();
    expect(component.currentStepKey()).toBe('cobro');
    const cta = fixture.nativeElement.querySelector('[data-testid="pos-primary-cta"]') as HTMLButtonElement;
    expect(cta.textContent).toContain('Cobrar');
    expect(cta.disabled).toBeFalse();
    const click = (): void => {
      cta.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      fixture.detectChanges();
    };

    now += 350;
    click();
    expect(sale).not.toHaveBeenCalled();

    now += 400;
    click();
    click();
    expect(sale).toHaveBeenCalledTimes(1);
  });

  it('QUI-1284: con el código obligatorio, Enter no cobra sin vendedor', async () => {
    posSettings.set({
      allow_anonymous_sales: true,
      anonymous_sales_as_default: true,
      seller_code_enabled: true,
      seller_code_required: true,
    });
    fixture.detectChanges();
    await methodsArrive();
    await pressEnter();
    await pressEnter();
    await pressEnter();
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(sale).not.toHaveBeenCalled();
  });
});
