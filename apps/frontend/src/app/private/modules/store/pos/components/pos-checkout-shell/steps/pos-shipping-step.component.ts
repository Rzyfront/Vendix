import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  Injector,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
  TemplateRef,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable, Subscription, shareReplay, tap, timeout } from 'rxjs';
import {
  FormControl,
  ReactiveFormsModule,
  FormsModule,
} from '@angular/forms';
import { Router } from '@angular/router';

import {
  CurrencyInputDirective,
  IconComponent,
  SelectorComponent,
  StepsLineComponent,
  ToggleComponent,
} from '../../../../../../../shared/components';
import type {
  PaymentSubmit,
  SelectorOption,
  StepsLineItem,
} from '../../../../../../../shared/components';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import {
  CurrencyFormatService,
  CurrencyPipe,
} from '../../../../../../../shared/pipes/currency';
import {
  AddressFormFieldsComponent,
  AddressPayload,
} from '../../../../../../../shared/components/address-form-fields/address-form-fields.component';
import { CountryService } from '../../../../../../../core/services/country.service';
import { preferredEstablishment } from '../../../../../../../shared/utils/customer-establishment-rows.util';
import { customerDisplayName } from '../../../../../../../shared/utils/customer-display-name.util';
import {
  GeocodingService,
  type GeocodePrecision,
} from '../../../../../ecommerce/services/geocoding.service';

import { PosPaymentService } from '../../../services/pos-payment.service';
import { SaleTicketAutoPrintService } from '../../../services/sale-ticket-auto-print.service';
import { finishInBackground } from '../../../../../../../core/utils/finish-in-background.util';
import { PosShippingService, type AddressScope } from '../../../services/pos-shipping.service';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import {
  CustomersService,
  CustomerAddressPayload,
} from '../../../../customers/services/customers.service';
import { CartState, ShippingContext, hasShipmentContext } from '../../../models/cart.model';
import { PosCustomerAddress } from '../../../models/customer.model';
import {
  PosShippingMethod,
  PosShippingAddress,
  PosShippingOption,
  PosShippingSaleData,
} from '../../../models/shipping.model';
import { PaymentRequest } from '../../../models/payment.model';
import type { PaymentLeg } from '../../../../../../../shared/components/payment-collector/payment-collector.model';
import type { PosPaymentLeg } from '../../../services/pos-payment.service';
import { randomUuid } from '../../../../../../../shared/utils/random-uuid.util';
import { posMethodsRequireLocation } from '../../../../../../../shared/utils/home-delivery-location.util';

/**
 * B11 — el collector emite tramos en camelCase (`PaymentLeg`); el backend
 * espera snake_case exacto (`PaymentLegDto`, `forbidNonWhitelisted`). Espeja
 * el helper homónimo de `pos-payment-step.component.ts` (mismo contrato, sin
 * exportarlo desde allá para no tocar un archivo fuera de las 5 asignadas
 * salvo necesidad).
 */
function toPosPaymentLegs(legs: PaymentLeg[]): PosPaymentLeg[] {
  return legs.map((leg) => ({
    store_payment_method_id: leg.storePaymentMethodId,
    amount: leg.amount,
    ...(leg.amountReceived != null ? { amount_received: leg.amountReceived } : {}),
    ...(leg.reference ? { payment_reference: leg.reference } : {}),
    ...(leg.bankAccountId != null ? { bank_account_id: leg.bankAccountId } : {}),
  }));
}

type FlashSection = 'shipping-method' | 'address' | 'customer';

/** Installment-shaped credit plan forwarded to `processShippingSale`. */
type ShippingCreditConfig = {
  num_installments: number;
  frequency: 'weekly' | 'biweekly' | 'monthly';
  first_installment_date: string;
  interest_rate: number;
  initial_payment: number;
  initial_payment_method_id?: number;
  /** QUI-1159 — destination account of a transferred initial payment. */
  initial_payment_bank_account_id?: number;
  /** Optional reference of a non-cash initial payment. */
  initial_payment_reference?: string;
};

/**
 * Paso 15b (lote C) — desglose fiscal de la ÚLTIMA cotización aceptada para
 * el método seleccionado. Copia tal cual el bloque del backend
 * (`ShippingOption.base`, `shipping_tax_amount`, `tax_is_inclusive`); nunca
 * se deriva en floats desde el costo.
 */
type QuotedShippingTax = {
  base: number;
  tax: number;
  taxIsInclusive: boolean;
};

/**
 * Normaliza el bloque fiscal de la opción cotizada. Cualquier campo ausente,
 * no numérico o incoherente (impuesto ≤ 0, base ≤ 0) ⇒ null: sin respaldo no
 * hay desglose. El modo ausente se lee como incluido (default del backend).
 */
function toQuotedShippingTax(option: {
  base?: unknown;
  shipping_tax_amount?: unknown;
  tax_is_inclusive?: unknown;
}): QuotedShippingTax | null {
  const base = Number(option.base);
  const tax = Number(option.shipping_tax_amount);
  if (!Number.isFinite(base) || !Number.isFinite(tax)) return null;
  if (tax <= 0 || base <= 0) return null;
  return { base, tax, taxIsInclusive: option.tax_is_inclusive !== false };
}

/**
 * Fase 5·B2b — `app-pos-shipping-step`.
 *
 * Cuerpo del paso **Envío** del checkout shell. Recolecta el método de envío,
 * la dirección de entrega (solo cuando el método lo requiere, omitiendo dirección
 * si es recoger en tienda), costo y notas.
 */
@Component({
  selector: 'app-pos-shipping-step',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ReactiveFormsModule,
    FormsModule,
    IconComponent,
    CurrencyPipe,
    CurrencyInputDirective,
    SelectorComponent,
    StepsLineComponent,
    ToggleComponent,
    AddressFormFieldsComponent,
  ],
  templateUrl: './pos-shipping-step.component.html',
  styleUrl: './pos-shipping-step.component.scss',
})
export class PosShippingStepComponent {
  private readonly destroyRef = inject(DestroyRef);

  // ── Inputs / two-way ──────────────────────────────────────────────────────
  readonly cartState = input<CartState | null>(null);
  readonly customerAlias = input<string>('');
  /** Nombre de la sede (opcional) al crear una dirección nueva del cliente. */
  readonly locationLabel = signal('');
  readonly editingOrderId = input<number | null>(null);
  /** The Cliente step renders delivery details from this component's template. */
  readonly detailsInCliente = input(false);
  /**
   * pos-envio-flujo — motor montado dentro del paso «Pedido»: el método llega
   * elegido desde la lista del paso (`initialMethodId`), así que no se pintan
   * las tarjetas de método ni el resumen/totales propios (el Resumen del
   * shell ya muestra el envío). Implica `detailsInCliente`.
   */
  readonly embedded = input(false);
  /** Método elegido en el paso «Pedido» (incluye recogida explícita). */
  readonly initialMethodId = input<number | null>(null);
  /**
   * Hotfix pos-direccion-cliente (P2): el usuario tiene
   * `store:pos:shipping_price_override`. Sin él no se ofrece ningún control de
   * precio a mano (el backend también lo rechaza).
   */
  readonly canOverridePrice = input(false);
  /**
   * QUI-1312 — la orden se crea sin pasar por el cobro, que es quien actualiza
   * la libreta: una guardada corregida aquí viaja completa y sin su id, para
   * que la orden quede con la dirección en vista y no con la anterior.
   */
  readonly addressForOrderOnly = input(false);
  readonly clientDeliveryDetails = viewChild<TemplateRef<unknown>>('clientDeliveryDetails');
  // ── Address capture (owned by shipping step according to method type) ───
  readonly address = signal<AddressPayload | null>(null);
  readonly addressValid = signal<boolean>(false);
  readonly showAddressErrors = signal<boolean>(false);
  readonly addressId = signal<number | null>(null);
  private readonly addressCustomerId = signal<number | null>(null);
  /**
   * Geocode precision + pin-confirmation state for the address currently in
   * view, mirroring `app-address-form-fields`' own signals (its emitted
   * `geocode_precision`/`pin_confirmed` for a freshly-typed address, or the
   * result of {@link ensureSavedAddressCoords} for a saved address that had
   * no coordinates yet). Non-blocking — only feeds `addressPrecisionBadge`.
   */
  readonly addressGeocodePrecision = signal<GeocodePrecision | null>(null);
  readonly addressPinConfirmed = signal<boolean>(false);
  readonly addressPrecisionBadge = computed<
    { text: string; tone: 'success' | 'warning'; icon: string } | null
  >(() => {
    if (this.addressPinConfirmed()) {
      return { text: 'Punto confirmado en el mapa', tone: 'success', icon: 'check-circle' };
    }
    // Tarifa fija: la precisión del punto no cambia el precio, así que no
    // se pide confirmar nada en el mapa.
    if (!this.requiresMapPoint()) return null;
    switch (this.addressGeocodePrecision()) {
      case 'exact':
        return { text: 'Ubicación exacta', tone: 'success', icon: 'check-circle' };
      case 'interpolated':
        return { text: 'Ubicación aproximada a la placa', tone: 'success', icon: 'map-pin' };
      case 'intersection':
        return { text: 'Ubicada en la esquina', tone: 'success', icon: 'map-pin' };
      case 'street':
        return {
          text: 'Solo encontramos la calle — confirma el punto en el mapa',
          tone: 'warning',
          icon: 'alert-triangle',
        };
      case 'area':
        return {
          text: 'Solo encontramos el barrio o sector — confirma el punto en el mapa',
          tone: 'warning',
          icon: 'alert-triangle',
        };
      default:
        return null;
    }
  });

  /** Stable form seed; emitted form values must never feed their own input. */
  readonly initialAddress = signal<AddressPayload | null>(null);
  readonly addressEditing = signal(false);
  private readonly addressForm = viewChild(AddressFormFieldsComponent);
  /** Delivery coverage hint (single municipality locks the address form). */
  readonly addressScope = signal<AddressScope | null>(null);
  private readonly shippingEdited = signal(false);
  private readonly freeAddressEdited = signal(false);
  /** QUI-1312 — la dirección en vista la escribió, ubicó o eligió la persona. */
  readonly addressByHand = signal(false);
  private quoteGeneration = 0;
  /** Manual tax quotes depend on amount/rate, not on address requotes. */
  private manualQuoteGeneration = 0;
  /**
   * Tarifa que el cajero tenía al rechazarse el cobro o el borrador: la
   * recotización la vuelve a elegir. Vive hasta que llega esa respuesta;
   * cambiar de método, dirección, cliente o precio la descarta
   * (`invalidateQuote`).
   */
  private rejectedRateId: number | null = null;
  private walletMultiAttemptKey: string | null = null;
  private walletMultiAttemptSignature: string | null = null;
  readonly shippingRateId = signal<number | null>(null);
  readonly quoteError = signal<string | null>(null);
  /** La última cotización falló por red/servidor (no por falta de tarifa). */
  private readonly quoteServerFailed = signal(false);
  readonly methodsLoaded = signal(false);
  /** P1-A r2 — la última carga de métodos falló (no es «sin métodos»). */
  readonly methodsLoadFailed = signal(false);
  readonly originalShipping = computed(() => {
    const original = this.cartState()?.shippingContext;
    return original && (hasShipmentContext(original) || original.shippingAddressId != null ||
      original.deliveryType === 'home_delivery') ? original : null;
  });
  readonly customerChanged = computed(() => {
    const original = this.originalShipping();
    return !!original && original.customerId !== undefined &&
      original.customerId !== (this.cartState()?.customer?.id ?? null);
  });
  readonly hasShippingChanges = computed(() => {
    if (!this.shippingEdited()) return false;
    const original = this.originalShipping();
    return !original || this.customerChanged() || this.freeAddressEdited() ||
      this.manualCostOverride() ||
      this.selectedShippingMethod()?.id !== original.shippingMethodId ||
      (this.isPickupMethod() ? null : this.addressId()) !== original.shippingAddressId ||
      this.shippingCost() !== Number(original.shippingCost ?? 0);
  });
  readonly preservationWarning = computed<string | null>(() => {
    const original = this.originalShipping();
    if (!original || this.hasShippingChanges()) return null;
    if (this.methodsLoaded() && !this.shippingMethods().some(
      (m) => m.id === original.shippingMethodId && m.is_active !== false,
    )) return 'El método original ya no está disponible. Se conservará el envío de la orden si no lo cambias.';
    if (!original.shippingAddress && original.deliveryType !== 'pickup') {
      return 'No se pudo cargar la dirección original. Se conservará sin sustituirla por la dirección principal del cliente.';
    }
    return null;
  });
  /** Untouched snapshots may be saved even if a historical method is inactive. */
  readonly editorValidationError = computed<string | null>(() => {
    if (this.customerChanged() && (!this.addressId() ||
      this.addressCustomerId() !== this.cartState()?.customer?.id)) {
      return 'Cambiaste el cliente. Selecciona una dirección guardada de este cliente antes de actualizar.';
    }
    if (this.originalShipping() && !this.hasShippingChanges()) return null;
    const error = this.getFirstValidationError();
    if (error) return error.message;
    if (!this.isPickupMethod() && (!this.addressId() || this.freeAddressEdited())) {
      return 'Guarda la dirección en la ficha del cliente y selecciónala aquí antes de actualizar. El editor no guarda cambios en la libreta de direcciones.';
    }
    return null;
  });

  readonly isPickupMethod = computed<boolean>(
    () => this.selectedShippingMethod()?.type === 'pickup',
  );

  readonly requiresAddress = computed<boolean>(() => {
    const m = this.selectedShippingMethod();
    return !!m && m.type !== 'pickup';
  });

  /**
   * Coordinator directive (requirement 3, 2026-09): a delivery method may
   * NEVER quote/charge a default rate for an address that has no resolved
   * point — neither a forward-geocode hit nor a confirmed map pin. This is
   * the single source of truth `getFirstValidationError`/`calculateShippingCost`
   * key off. The cashier's own device sits at the store, so the POS never
   * offers GPS (`[allowGeolocation]="false"` on both `app-address-form-fields`
   * usages below) — marking the pin on the map is the only path to a location
   * once geocoding fails.
   */
  readonly hasResolvedLocation = computed<boolean>(() => {
    const a = this.address();
    return !!a && Number.isFinite(a.latitude) && Number.isFinite(a.longitude);
  });

  /**
   * Hotfix envío tarifa fija (Rafael, 2026-12-10): «si el cliente no usa
   * cálculo de precio por distancia, el sistema ahí no intente calcular
   * nada, sino que simplemente dé el precio que el cliente tiene fijado».
   * Solo un método de domicilio con `distance_pricing_enabled === true`
   * necesita un punto resuelto; uno de tarifa fija cotiza su zona con la
   * dirección escrita (el backend ya ignora coords sin distancia:
   * `ShippingCalculatorService.resolveQuoteDistances`). El mapa sigue
   * disponible y opcional: un punto marcado se guarda, pero no bloquea.
   */
  readonly requiresMapPoint = computed<boolean>(() =>
    // `false` explícito = tarifa fija. Un dato ausente (p. ej. el snapshot
    // `original.shippingMethod` de una orden) conserva la conducta previa,
    // igual que el checkout y el agente IA.
    this.requiresAddress() && this.selectedShippingMethod()?.distance_pricing_enabled !== false,
  );

  /** La dirección actual basta para cotizar el método elegido. */
  readonly hasQuotableLocation = computed<boolean>(() =>
    !this.requiresMapPoint() || this.hasResolvedLocation(),
  );

  /**
   * Hotfix pos-cliente (Rafael, 2026-12-20): «si la tienda tiene tarifa fija,
   * que no la calcule: que de una vez me diga el valor». Misma regla que la
   * tienda en línea (`homeDeliveryRequiresLocation`): ningún método de
   * domicilio activo cobra por distancia. Solo entonces la tarifa se toma de
   * una cotización ya hecha (precargada con la ciudad de cobertura de la
   * tienda) sin «Calculando…»; con distancia, nada cambia.
   */
  readonly storeFixedRateOnly = computed<boolean>(() =>
    this.methodsLoaded() && !posMethodsRequireLocation(this.activeShippingMethods()),
  );
  /** Cotizaciones de tarifa fija ya resueltas, por destino + carrito. */
  private readonly fixedQuoteResults = new Map<string, PosShippingOption[]>();
  /** Cotizaciones de tarifa fija en vuelo (la precarga y el motor comparten una). */
  private readonly fixedQuoteRequests = new Map<string, Observable<PosShippingOption[]>>();

  /** Keep the missing-method reason visible for a delivery address, not only
   * during the short validation flash shown after an attempted charge. */
  readonly missingShippingMethodReason = computed<string | null>(() =>
    this.address()?.address_line1 && !this.selectedShippingMethod()
      ? 'Selecciona un método de envío antes de guardar o cobrar esta entrega a domicilio.'
      : null,
  );

  readonly addressSummary = computed<string>(() => {
    const a = this.address();
    if (!a) return 'Sin dirección';
    return [a.address_line1, a.city].filter(Boolean).join(', ') || 'Sin dirección';
  });

  /**
   * Nombra los campos nullable de `addresses` (Prisma: `state_province`,
   * `phone_number`) que faltan en la dirección guardada actual, para el aviso
   * que precede el formulario precargado en `#clientDeliveryDetails`.
   */
  readonly missingAddressFieldsLabel = computed<string>(() => {
    const a = this.address();
    if (!a) return '';
    const missing: string[] = [];
    if (!a.state_province) missing.push('el departamento');
    if (!a.phone_number) missing.push('el teléfono');
    return missing.join(' y ');
  });

  // ── Outputs ───────────────────────────────────────────────────────────────
  readonly shippingCompleted = output<any>();
  /**
   * R3 — the cashier tapped a delivery choice (method, saved address or rate).
   * The shell moves on when that tap left the open section complete.
   */
  readonly selectionMade = output<void>();

  private readonly router = inject(Router);
  private readonly paymentService = inject(PosPaymentService);
  private readonly injector = inject(Injector);
  private readonly shippingService = inject(PosShippingService);
  private readonly customersService = inject(CustomersService);
  private readonly toastService = inject(ToastService);
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly countryService = inject(CountryService);
  private readonly geocodingService = inject(GeocodingService);
  /**
   * Backfill in flight for the saved address in view ({@link
   * ensureSavedAddressCoords}). Only one saved address is in view at a time:
   * leaving it (another address, a new or edited one) cancels it.
   */
  private savedAddressGeocode: { id: number | null; persist: boolean; sub: Subscription } | null = null;
  /**
   * La dirección escrita a mano quedó sin ubicar porque el cajero salió del
   * sub-paso «Dirección» con la búsqueda pendiente (P1-1 del release #1850).
   * La próxima llegada a «Costo» con un método por distancia la retoma el POS.
   * Se olvida si el formulario vuelve a ubicarla o si cambia la dirección.
   */
  private typedAddressLocatePending = false;
  /**
   * `locationKey` del texto al que pertenecen las coordenadas de `address()`.
   * Si el texto cambió y las coordenadas no, son de la dirección anterior
   * (el formulario solo las borra cuando responde su búsqueda, y con tarifa
   * fija ni siquiera avisa que ubica).
   */
  private coordsLocationKey: string | null = null;
  /**
   * The saved address in view may be located in the background (it was
   * loaded/selected with backfill allowed, not just opened for editing).
   * Lets a later switch to a distance-priced method locate it then, since a
   * fixed-rate method (or none yet) skips the geocode up front.
   */
  private savedAddressBackfillAllowed = false;

  readonly currencySymbol = this.currencyService.currencySymbol;

  // ── Shipping state ────────────────────────────────────────────────────────
  readonly shippingMethods = signal<PosShippingMethod[]>([]);
  /**
   * QUI-844 — lo que ve el cajero al elegir envío a domicilio: solo métodos
   * activos. La lista completa se conserva para la preservación de snapshots
   * históricos (un original inactivo intacto sigue guardable).
   */
  readonly activeShippingMethods = computed<PosShippingMethod[]>(() =>
    this.shippingMethods().filter((m) => m.is_active !== false),
  );
  readonly selectedShippingMethod = signal<PosShippingMethod | null>(null);
  readonly shippingCost = signal<number>(0);
  readonly calculatedShippingCost = signal<number | null>(null);
  readonly manualCostOverride = signal<boolean>(false);
  /** Cashier input: gross for inclusive rates, base for additive rates. */
  readonly manualShippingPrice = signal<number>(0);
  /** Motivo opcional del precio a mano; viaja a la auditoría `shipping_price_overridden`. */
  readonly manualShippingReason = signal('');
  readonly manualQuotedShippingTax = signal<QuotedShippingTax | null>(null);
  readonly isCalculatingShipping = signal<boolean>(false);
  /**
   * La dirección guardada se está ubicando en el mapa (solo métodos que cobran
   * por distancia). Mientras tanto el envío está «calculando», nunca «sin
   * ubicar».
   */
  readonly locatingAddress = signal<boolean>(false);
  /**
   * La dirección escrita a mano espera su ubicación en el mapa: refleja tal
   * cual `locatingChange` de `app-address-form-fields` (debounce armado o
   * geocodificación vigente en vuelo). El tope vive en el formulario
   * ({@link MANUAL_LOCATING_TIMEOUT_MS} vía `locatingTimeoutMs`), así que el
   * POS no guarda estado propio que pueda desincronizarse. Solo cuenta con un
   * método por distancia; la tarifa fija nunca geocodifica.
   */
  readonly manualAddressLocating = signal<boolean>(false);
  /** Tope de la ubicación de la dirección escrita a mano: luego, «sin ubicar». */
  static readonly MANUAL_LOCATING_TIMEOUT_MS = 15000;
  readonly manualLocatingTimeoutMs = PosShippingStepComponent.MANUAL_LOCATING_TIMEOUT_MS;
  /**
   * Tope de la geocodificación de una dirección guardada: si el servicio no
   * responde, el cobro sale de «Calculando envío…» a «sin ubicar» con la
   * opción de poner el precio a mano.
   */
  static readonly SAVED_ADDRESS_GEOCODE_TIMEOUT_MS = 10000;
  /** La cotización todavía no terminó: ubicando la dirección o pidiendo la tarifa. */
  readonly quoteResolving = computed<boolean>(
    () => this.isCalculatingShipping() ||
      ((this.locatingAddress() || this.manualAddressLocating()) && this.requiresMapPoint()),
  );
  /**
   * «Poner precio a mano» abrió el campo y el cajero todavía no escribió un
   * valor: el cobro espera ese valor (P2-2, nunca regalar el envío por omisión).
   */
  readonly manualPriceAwaitingValue = signal<boolean>(false);
  /**
   * Paso 15b — bloque fiscal de la última cotización aceptada. Solo lo
   * escribe el handler de `calculateShippingCost`; lo limpian los cambios de
   * insumos de cotización (vía `invalidateQuote`, salvo el toggle manual que
   * lo preserva para poder restaurar el desglose al volver a automático).
   */
  readonly quotedShippingTax = signal<QuotedShippingTax | null>(null);

  /**
   * B6 — todas las tarifas devueltas por el backend para el método
   * seleccionado (antes se descartaban todas menos la primera). Vacío o
   * un solo elemento ⇒ sin selector visible (comportamiento igual a hoy).
   */
  readonly rateOptions = signal<PosShippingOption[]>([]);
  readonly rateSelectorOptions = computed<SelectorOption[]>(() =>
    this.rateOptions().map((o) => ({
      value: o.rate_id ?? o.id,
      label: [o.rate_name || o.method_name, o.zone_name]
        .filter(Boolean)
        .join(' · '),
      description: this.currencyService.format(o.cost),
    })),
  );
  readonly customShippingRateBlockReason = computed<string | null>(() => {
    const method = this.selectedShippingMethod();
    if (!method || !this.methodsLoaded()) return 'Espera a que se carguen los métodos de envío.';
    if (method.is_active === false || !this.shippingMethods().some(
      (candidate) => candidate.id === method.id && candidate.is_active !== false,
    )) return 'El método seleccionado no está activo.';
    if (this.isCalculatingShipping()) return 'Espera a que termine la cotización actual.';
    const selectedRateId = this.shippingRateId();
    if (selectedRateId != null && this.rateOptions().some(
      (option) => (option.rate_id ?? option.id) === selectedRateId,
    )) return 'Ya hay una tarifa disponible para el método seleccionado.';
    if (this.manualCostOverride()) return 'La tarifa personalizada ya está activa.';
    if (this.requiresAddress() && !this.addressValid()) {
      return 'Completa una dirección válida para habilitar esta opción.';
    }
    return null;
  });
  readonly canUseCustomShippingRate = computed<boolean>(() =>
    this.customShippingRateBlockReason() === null,
  );

  // ── Envío sub-wizard (presentación; espeja el patrón de Cobro) ────────────
  /** Sub-paso activo del paso Envío: 0=Método · 1=Dirección (si no pickup) · Costo (terminal). */
  readonly shipSubStep = signal<number>(0);
  /** Sub-pasos dinámicos reflejados en el `app-steps-line` vertical. */
  readonly shipSubSteps = computed<StepsLineItem[]>(() => {
    if (this.detailsInCliente()) return [{ label: 'Costo' }];
    if (this.requiresAddress()) {
      return [
        { label: 'Método' },
        { label: 'Dirección' },
        { label: 'Costo' },
      ];
    }
    return [
      { label: 'Método' },
      { label: 'Costo' },
    ];
  });

  /** True cuando el sub-paso activo es el sub-paso terminal de Costo. */
  readonly isCostSubStep = computed<boolean>(
    () => this.detailsInCliente() || this.shipSubStep() === (this.requiresAddress() ? 2 : 1),
  );

  // ── Processing ────────────────────────────────────────────────────────────
  readonly isProcessing = signal<boolean>(false);

  // ── Validation flash ──────────────────────────────────────────────────────
  readonly flashSection = signal<FlashSection | null>(null);
  readonly flashMessage = signal<string>('');
  private flashTimeout: ReturnType<typeof setTimeout> | null = null;

  // ── Forms ─────────────────────────────────────────────────────────────────
  /**
   * Delivery notes are the only free-text field still owned here; the address
   * itself is captured upstream by `app-address-form-fields` and arrives via
   * the `address` input.
   */
  readonly notesControl = new FormControl<string>('', { nonNullable: true });

  get deliveryNotesControl(): FormControl {
    return this.notesControl;
  }

  get customerDisplayName(): string {
    const alias = this.customerAlias().trim();
    if (alias) return alias;
    const customer = this.cartState()?.customer;
    if (!customer) return 'Seleccionar cliente';
    // Razón social primero (persona jurídica), luego nombre y apellido.
    return customerDisplayName(customer, 'Cliente sin nombre');
  }

  /**
   * Cart total before shipping — the "Subtotal" line of the totals card. Mirrors
   * the base used by {@link totalWithShipping} (`summary.total` = subtotal + tax
   * − discount, i.e. the grand total pre-envío).
   */
  readonly subtotal = computed<number>(() => this.cartState()?.summary?.total || 0);

  readonly totalWithShipping = computed<number>(
    () => this.subtotal() + this.shippingCost(),
  );
  /**
   * Tarifa configurada de la tienda que cobra $0 (tipo `free`, o una tarifa
   * de zona en cero) aplicada automáticamente a un domicilio. La UI la nombra
   * «Envío gratis (tarifa de la tienda)» en vez de «(automático) $0».
   */
  readonly isFreeConfiguredRate = computed<boolean>(() =>
    // Una orden existente sin editar muestra su valor guardado, no la tarifa vigente.
    !(this.originalShipping() && !this.hasShippingChanges()) &&
    this.requiresAddress() && !this.manualCostOverride() && !this.isCalculatingShipping() &&
    this.shippingRateId() != null && this.calculatedShippingCost() === 0 &&
    this.shippingCost() === 0,
  );

  readonly shippingCostPending = computed<boolean>(() =>
    !this.manualCostOverride() && !this.shippingRateId() &&
    (this.requiresAddress() || !this.originalShipping() || this.hasShippingChanges()),
  );

  /**
   * Paso 15b — desglose visible al cajero (base + impuesto del envío). Solo
   * cuando la cotización trae impuesto > 0 para el método actual: pickup no
   * muestra desglose en esta superficie, y costo manual o sin respaldo fiscal
   * tampoco produce filas.
   */
  readonly shippingTaxBreakdown = computed<QuotedShippingTax | null>(() => {
    if (this.isPickupMethod()) return null;
    return this.manualCostOverride()
      ? this.manualQuotedShippingTax()
      : this.quotedShippingTax();
  });

  /** Etiqueta del modo de la tarifa para el desglose: Incluido/Agregado. */
  readonly shippingTaxModeLabel = computed<string>(() =>
    this.shippingTaxBreakdown()?.taxIsInclusive === false ? 'Agregado' : 'Incluido',
  );

  readonly manualInputIsBase = computed<boolean>(() =>
    this.rateOptions().find((o) => (o.rate_id ?? o.id) === this.shippingRateId())
      ?.tax_is_inclusive === false,
  );

  /**
   * El costo manual pierde la tarifa y su impuesto: avisar al cajero, pero
   * solo cuando la cotización vigente sí traía impuesto (si la tarifa no
   * tiene impuesto no hay nada que perder y el aviso sería ruido).
   */
  readonly manualTaxUnavailable = computed<boolean>(() =>
    this.manualCostOverride() &&
    !this.shippingRateId(),
  );

  /**
   * Reactive confirm gate (signal-based so the shell footer recomputes). Mirrors
   * the shipping half of the legacy `canConfirm` (the payment half is validated
   * by the Cobro step / collector, not here). The address now arrives via the
   * `address` input captured in the Cliente step.
   */
  readonly canConfirm = computed<boolean>(() =>
    !!this.cartState()?.items?.length && !this.getFirstValidationError(),
  );

  /**
   * pos-envio-flujo — por qué no hay envío calculado, cuando la cotización ya
   * terminó y no hay tarifa ni precio a mano:
   * - `unlocated`: dirección completa que no se pudo ubicar en el mapa;
   * - `no_rate`: el método no tiene tarifa/cobertura para esa dirección;
   * - `error`: falló la red o el servidor.
   * `null` mientras se cotiza, con tarifa, con precio manual, sin método o
   * mientras la dirección todavía está incompleta (eso es un dato faltante del
   * paso, no un fallo del cálculo). Alimenta el aviso de «Cobro».
   */
  readonly quoteFailure = computed<'unlocated' | 'no_rate' | 'error' | null>(() => {
    const method = this.selectedShippingMethod();
    if (!method || this.quoteResolving() || this.manualCostOverride()) return null;
    if (this.shippingRateId() != null) return null;
    if (this.originalShipping() && !this.hasShippingChanges() && !this.customerChanged()) return null;
    if (method.type !== 'pickup') {
      const a = this.address();
      if (!this.addressValid() || !a?.address_line1 || !a?.city) return null;
      if (!this.hasQuotableLocation()) return 'unlocated';
    }
    if (!this.quoteError()) return null;
    return this.quoteServerFailed() ? 'error' : 'no_rate';
  });

  constructor() {
    this.loadShippingMethods();
    this.currencyService.loadCurrency();
    this.shippingService
      .getAddressScope()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((scope) => this.addressScope.set(scope));

    // Hydration only depends on order identity/snapshot and customer identity.
    // Cart totals, navigation and asynchronous method responses must not reset edits.
    let lastSnapshot: ShippingContext | null | undefined;
    let lastOrderId: number | null | undefined;
    let lastCustomerId: number | null | undefined;
    let lastPreferredAddressId: number | null | undefined;
    let lastCustomerStamp = 0;
    effect(() => {
      const cart = this.cartState();
      const snapshot = cart?.shippingContext;
      const orderId = cart?.linkedOrderId;
      const customerId = cart?.customer?.id ?? null;
      // Establecimiento elegido en el buscador (una línea por sede).
      const preferredAddressId = cart?.customer?.preferred_address_id ?? null;
      const customerStamp = cart?.customer?.updated_at
        ? new Date(cart.customer.updated_at).getTime() || 0
        : 0;
      untracked(() => {
        if (snapshot !== lastSnapshot || orderId !== lastOrderId) {
          lastSnapshot = snapshot;
          lastOrderId = orderId;
          lastCustomerId = customerId;
          lastPreferredAddressId = preferredAddressId;
          lastCustomerStamp = customerStamp;
          this.hydrateShipping();
        } else if (customerId !== lastCustomerId) {
          // Hotfix pos-cliente — dirección escrita a mano sin cliente (alias o
          // venta todavía sin cliente): es la del domicilio que se está
          // tomando, no la de otro cliente, así que el cliente que llega
          // (p. ej. recién creado, sin libreta) la conserva.
          const carriedAddress = lastCustomerId == null && customerId != null &&
            this.addressId() == null && this.address()?.address_line1
            ? this.address()
            : null;
          lastCustomerId = customerId;
          lastPreferredAddressId = preferredAddressId;
          lastCustomerStamp = customerStamp;
          this.invalidateQuote();
          this.freeAddressEdited.set(false);
          // Hotfix pos-direccion-cliente (H1): ni el costo, ni la tarifa, ni un
          // precio puesto a mano para el cliente anterior pasan al nuevo.
          this.clearManualPrice();
          const original = this.originalShipping();
          if (original && !this.customerChanged()) {
            // Editando una orden y se volvió a su cliente: su envío original.
            this.shippingCost.set(Number(original.shippingCost ?? 0));
            this.calculatedShippingCost.set(Number(original.shippingCost ?? 0));
            this.shippingRateId.set(original.shippingRateId ?? null);
          } else {
            this.resetQuoteResult();
          }
          // A new customer never silently receives the former customer's address.
          this.setAddress(!this.customerChanged() && original ? original.shippingAddress ?? null : null,
            !this.customerChanged() && original ? original.shippingAddressId : null);
          if (!original) this.loadDefaultAddress();
          // Editando una orden: elegir el cliente por una línea de sede es una
          // elección explícita de dirección, no la "heredada" del cliente previo.
          else if (this.customerChanged()) this.applyPreferredAddress();
          if (carriedAddress && !original && this.addressId() == null) {
            this.adoptTypedAddress({
              ...carriedAddress,
              phone_number: carriedAddress.phone_number || cart?.customer?.phone || null,
            });
          }
        } else if (preferredAddressId !== lastPreferredAddressId) {
          // Mismo cliente, otra sede elegida en el buscador.
          lastPreferredAddressId = preferredAddressId;
          lastCustomerStamp = customerStamp;
          this.applyPreferredAddress();
        } else if (customerStamp !== lastCustomerStamp) {
          // QUI-1255 — el mismo cliente fue editado inline desde el checkout.
          // Esa edición nunca cambia direcciones de envío, así que la dirección
          // activa no se toca: volver a poner la fila guardada borraría la calle
          // o el punto que el cajero ya corrigió en «Envío» (solo se guardan al
          // cobrar) y dejaría el costo cotizado para otra dirección. Lo único
          // derivado es el teléfono precargado de un formulario aún sin llenar.
          lastCustomerStamp = customerStamp;
          const customer = cart?.customer;
          if (
            !this.addressId() &&
            !this.freeAddressEdited() &&
            !this.address()?.address_line1 &&
            customer?.phone
          ) {
            const currentInit = this.initialAddress();
            if (currentInit && !currentInit.address_line1) {
              this.initialAddress.set({
                ...currentInit,
                phone_number: customer.phone,
              });
            }
          }
        }
      });
    });

    // Only fresh shipping flows use the keyboard-friendly first active method.
    effect(() => {
      const methods = this.shippingMethods();
      const original = this.originalShipping();
      const selected = this.selectedShippingMethod();
      this.initialMethodId();
      untracked(() => {
        const picked = this.initialMethodId() != null
          ? this.activeShippingMethods().find((m) => m.id === this.initialMethodId()) ?? null
          : null;
        if (picked) {
          // pos-envio-flujo — el método llega elegido desde el paso «Pedido»
          // (incluida la recogida, que ahí es una elección explícita).
          if (picked.id !== selected?.id) this.selectShippingMethod(picked, { advance: false });
        } else if (original) {
          if (!this.shippingEdited()) {
            const method = methods.find((m) => m.id === original.shippingMethodId);
            if (method) this.selectedShippingMethod.set(method);
          }
        } else if (!selected) {
          // Hotfix remision-direccion-pos: este paso solo existe para
          // «Domicilio». Autoseleccionar «Recoger en tienda» (si era el primer
          // método activo) guardaba la venta como recogida y SIN dirección,
          // aunque el cajero viera la dirección elegida. Se prefiere el primer
          // método de envío real; recogida queda como elección explícita.
          const active = this.activeShippingMethods();
          const first = active.find((m) => m.type !== 'pickup') ?? active[0];
          if (first) this.selectShippingMethod(first, { advance: false, userInitiated: false });
        }
      });
    });

    // Auto-clear address errors when valid
    effect(() => {
      if (this.addressValid()) {
        untracked(() => this.showAddressErrors.set(false));
      }
    });

    // Clamp sub-step when shipSubSteps changes
    effect(() => {
      const len = this.shipSubSteps().length;
      untracked(() => {
        if (this.shipSubStep() >= len) {
          this.shipSubStep.set(Math.max(0, len - 1));
        }
      });
    });

    // Existing snapshots are never re-quoted on mount. After an intentional
    // edit, changes to the quote inputs invalidate every older HTTP response.
    effect(() => {
      this.address();
      this.selectedShippingMethod();
      this.cartState()?.items;
      const edited = this.hasShippingChanges();
      const original = this.originalShipping();
      const manual = this.manualCostOverride();
      untracked(() => {
        if ((!original || edited) && !manual) this.calculateShippingCost();
      });
    });

    // Hotfix pos-cliente — tarifa fija: la cotización de la ciudad de
    // cobertura se pide en cuanto se conocen métodos, cobertura y carrito, así
    // el valor ya está listo al elegir domicilio o dirección.
    effect(() => {
      const destination = this.fixedRatePreviewDestination();
      const items = this.quoteItems();
      const fixedOnly = this.storeFixedRateOnly();
      untracked(() => {
        if (!destination || !items.length || !fixedOnly) return;
        this.fixedQuote$(destination, items)
          ?.pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            // Domicilio ya elegido sin dirección: el valor aparece en cuanto llega.
            next: () => {
              // Con tarifa puesta ya se aplicó: repetirlo perdería la elegida.
              if (this.shippingRateId() == null && !this.address()?.city && this.fixedRateApplies() && !this.manualCostOverride() &&
                (!this.originalShipping() || this.hasShippingChanges())) {
                this.calculateShippingCost();
              }
            },
            error: () => undefined,
          });
      });
    });

    inject(DestroyRef).onDestroy(() => {
      if (this.flashTimeout) clearTimeout(this.flashTimeout);
    });
  }

  // ── Loaders ──────────────────────────────────────────────────────────────
  private loadShippingMethods(): void {
    this.shippingService
      .getShippingMethods()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (methods) => this.adoptShippingMethods(methods),
        error: () => {
          this.methodsLoadFailed.set(true);
          this.methodsLoaded.set(true);
        },
      });
  }

  /**
   * P1-A r2 — recibe la lista de métodos que el paso «Pedido» ya cargó cuando
   * la carga propia del motor falló: el método pulsado en «Pedido» siempre
   * llega al motor (si no, «Pedido» esperaría para siempre sin aviso).
   */
  adoptShippingMethods(methods: PosShippingMethod[]): void {
    this.shippingMethods.set(methods ?? []);
    this.methodsLoadFailed.set(false);
    this.methodsLoaded.set(true);
  }

  // ── Envío sub-wizard (navegación presentacional) ──────────────────────────
  /**
   * Salta el sub-wizard de Envío a un sub-paso (clamp al rango). Presentacional:
   * volver atrás NO resetea método/costo — el estado vive en sus propios
   * signals; el colapso solo cambia el índice activo.
   */
  goToShipSubStep(i: number): void {
    if (i < 0 || i >= this.shipSubSteps().length) return;
    // Salir del sub-paso «Dirección» destruye `app-address-form-fields`: su
    // `locatingChange(false)` ya no llega y su geocode pendiente se cancela.
    // Sin esto el cobro se queda en «Calculando…» para siempre y nunca ofrece
    // «Usar tarifa personalizada» (P1-1 del release #1850).
    const leavingAddressForm = !this.detailsInCliente() && this.requiresAddress() &&
      this.shipSubStep() === 1 && i !== 1;
    this.shipSubStep.set(i);
    if (leavingAddressForm) {
      this.dropStaleTypedCoords();
      // El formulario se destruye: al volver se siembra con `initialAddress`.
      // En una venta nueva, que sea lo que el cajero ya escribió y no el
      // formulario vacío (en una guardada u orden existente es la referencia
      // de `freeAddressEdited` y no se toca).
      const typed = this.address();
      if (typed && this.isNewTypedAddress()) this.initialAddress.set(typed);
      if (this.manualAddressLocating()) {
        this.manualAddressLocating.set(false);
        this.typedAddressLocatePending = true;
      }
    }
    // Hacia «Costo» el POS termina de ubicar la dirección escrita (con su
    // propio tope): o cotiza por distancia o cae en «sin ubicar» con la
    // tarifa personalizada. Hacia atrás (método) no se busca nada: queda
    // pendiente para la próxima llegada a «Costo».
    if (i > 1 && this.typedAddressLocatePending && this.requiresMapPoint()) {
      this.typedAddressLocatePending = false;
      this.locateTypedAddress();
    }
  }

  /**
   * Mientras el formulario ubica un texto nuevo, sus coordenadas siguen
   * siendo las de la dirección ANTERIOR (el formulario solo las borra cuando
   * responde su búsqueda). Al destruirlo con la búsqueda pendiente se
   * descartan aquí: cotizar con ese punto cobraría la distancia de otra
   * dirección. Un pin confirmado a mano nunca se toca (editar el texto ya
   * apaga la confirmación en el formulario).
   */
  private dropStaleTypedCoords(): void {
    const a = this.address();
    if (!a || this.addressPinConfirmed()) return;
    if (a.latitude == null && a.longitude == null) return;
    if (this.locationKey(a) === this.coordsLocationKey) return;
    const unlocated: AddressPayload = {
      ...a, latitude: null, longitude: null, geocode_precision: null,
      ...('has_location' in a ? { has_location: false } : {}),
    };
    this.address.set(unlocated);
    this.coordsLocationKey = null;
    // Sin punto: la próxima llegada a «Costo» con un método por distancia la ubica.
    this.typedAddressLocatePending = true;
    // Una guardada editada (o la de una orden existente) conserva su
    // `initialAddress`: es la referencia de `freeAddressEdited`.
    if (this.isNewTypedAddress()) this.initialAddress.set(unlocated);
    this.addressGeocodePrecision.set(null);
    this.invalidateQuote();
    if (!this.manualCostOverride() && !this.isPickupMethod()) this.isCalculatingShipping.set(true);
  }

  /**
   * La dirección escrita a mano se quedó sin ubicar porque el formulario se
   * destruyó con la búsqueda pendiente: la retoma el POS con la misma ruta que
   * las direcciones guardadas, sin guardar nada en la libreta. Un acierto de
   * nivel 'street' se aplica y cotiza sin abrir el mapa (el cajero ya está en
   * «Costo»); el badge de precisión sigue a la vista y puede volver a
   * «Dirección» para afinar el pin.
   */
  /** Dirección escrita desde cero en una venta nueva (sin libreta ni orden detrás). */
  private isNewTypedAddress(): boolean {
    return this.addressId() == null && !this.originalShipping();
  }

  private locateTypedAddress(): void {
    const address = this.address();
    if (!address) return;
    this.ensureSavedAddressCoords(this.addressId(), address, { persist: false });
  }

  // ── Shipping methods ──────────────────────────────────────────────────────
  selectShippingMethod(
    method: PosShippingMethod,
    opts?: { advance?: boolean; userInitiated?: boolean },
  ): void {
    if (method.is_active === false) return;
    const changed = this.selectedShippingMethod()?.id !== method.id;
    if (changed) {
      this.invalidateQuote();
      this.selectedShippingMethod.set(method);
      this.manualCostOverride.set(false);
      this.shippingRateId.set(null);
      if (opts?.userInitiated !== false) this.shippingEdited.set(true);
      const original = this.originalShipping();
      if (original && method.id === original.shippingMethodId &&
        this.addressId() === original.shippingAddressId && !this.freeAddressEdited() && !this.customerChanged()) {
        this.shippingCost.set(Number(original.shippingCost ?? 0));
        this.calculatedShippingCost.set(Number(original.shippingCost ?? 0));
        this.shippingRateId.set(original.shippingRateId);
      } else if (method.type === 'pickup') {
        this.shippingCost.set(0);
        this.calculatedShippingCost.set(null);
        this.isCalculatingShipping.set(true);
      } else {
        this.isCalculatingShipping.set(!this.cachedFixedQuote());
      }
      // Tarifa fija: el punto no cambia el precio, así que la búsqueda de la
      // guardada que siga en vuelo se cancela (su respuesta tardía reabriría
      // «Calculando envío…»). Al volver a un método por distancia se relanza
      // abajo.
      if (!this.requiresMapPoint()) this.cancelSavedAddressGeocode();
      // Con tarifa fija no se geocodificó la guardada; si ahora el método
      // cobra por distancia, se intenta ubicarla como antes.
      const savedId = this.addressId();
      const current = this.address();
      if (savedId != null && current && this.savedAddressBackfillAllowed &&
        !this.freeAddressEdited()) {
        this.ensureSavedAddressCoords(savedId, current);
      }
    }
    if (opts?.advance !== false) this.goToShipSubStep(1);
  }

  /** Tap on a shipping method card (programmatic selections do not emit). */
  onMethodTap(method: PosShippingMethod, opts?: { advance?: boolean }): void {
    this.selectShippingMethod(method, opts);
    this.selectionMade.emit();
  }

  private hydrateShipping(): void {
    this.manualAddressLocating.set(false);
    this.invalidateQuote();
    this.manualPriceAwaitingValue.set(false);
    this.shippingEdited.set(false);
    this.freeAddressEdited.set(false);
    this.addressEditing.set(false);
    this.manualCostOverride.set(false);
    this.manualShippingReason.set('');
    this.shipSubStep.set(0);
    const original = this.originalShipping();
    this.shippingCost.set(Number(original?.shippingCost ?? 0));
    this.calculatedShippingCost.set(original ? Number(original.shippingCost ?? 0) : null);
    this.shippingRateId.set(original?.shippingRateId ?? null);
    this.selectedShippingMethod.set(original
      ? this.shippingMethods().find((m) => m.id === original.shippingMethodId)
        ?? original.shippingMethod ?? null
      : null);
    if (original) {
      this.setAddress(this.customerChanged() ? null : original.shippingAddress ?? null,
        this.customerChanged() ? null : original.shippingAddressId);
    } else {
      this.loadDefaultAddress();
    }
  }

  /** Preselecciona la sede elegida en el buscador, si sigue en la libreta del cliente. */
  private applyPreferredAddress(): void {
    const preferred = preferredEstablishment(this.cartState()?.customer);
    if (preferred) this.selectSavedAddress(preferred.id);
  }

  private loadDefaultAddress(): void {
    const customer = this.cartState()?.customer;
    const addresses = customer?.addresses;
    // Sede elegida en el buscador → principal → primera (el usuario puede cambiarla).
    const address = preferredEstablishment(customer) ??
      addresses?.find((a) => a.is_primary) ?? addresses?.[0];
    if (address) {
      const payload = this.toAddressPayload(address);
      this.setAddress(payload, address.id);
      this.savedAddressBackfillAllowed = true;
      this.ensureSavedAddressCoords(address.id, payload);
      // La dirección principal guardada puede tener `state_province` o
      // `phone_number` nulos (columnas nullable en Prisma): abrir el
      // formulario precargado en vez de solo un resumen sin vía de completarla.
      this.addressEditing.set(!this.addressValid());
    } else {
      this.setAddress(null, null);
      // Prefill contact once, without making a blank address look valid.
      this.initialAddress.set({
        address_line1: null, address_line2: null, city: null,
        state_province: null, country_code: 'CO', postal_code: null,
        phone_number: this.cartState()?.customer?.phone ?? null,
        latitude: null, longitude: null,
      });
    }
  }

  onLocationLabelInput(event: Event): void {
    this.locationLabel.set((event.target as HTMLInputElement).value);
  }

  /**
   * Hotfix pos-cliente — una dirección escrita (aún sin guardar en la libreta)
   * pasa al cliente que acaba de llegar: queda en el formulario como dirección
   * nueva, se cotiza y se guarda en su libreta al cobrar, como cualquier otra.
   */
  private adoptTypedAddress(address: AddressPayload): void {
    this.setAddress(address, null);
    this.shippingEdited.set(true);
  }

  /**
   * QUI-1312 — dirección que el cliente escribió en un chat: entra al
   * formulario como si se hubiera digitado, se ubica si el método cobra por
   * distancia y la persona la completa o la corrige.
   */
  prefillTypedAddress(address: AddressPayload): void {
    this.beginNewAddress();
    this.adoptTypedAddress(address);
    this.locateTypedAddress();
  }

  private setAddress(address: AddressPayload | null, id: number | null): void {
    // Whatever address was in view, its pending location no longer applies.
    this.cancelSavedAddressGeocode();
    this.typedAddressLocatePending = false;
    this.coordsLocationKey = this.hasCoords(address) ? this.locationKey(address) : null;
    this.savedAddressBackfillAllowed = false;
    this.addressByHand.set(false);
    this.address.set(address);
    this.initialAddress.set(address);
    this.addressId.set(id);
    this.addressCustomerId.set(id ? this.cartState()?.customer?.id ?? null : null);
    this.addressValid.set(!!(address?.address_line1 && address.city &&
      address.state_province && address.country_code && address.phone_number));
    this.addressGeocodePrecision.set(address?.geocode_precision ?? null);
    this.addressPinConfirmed.set(!!address?.pin_confirmed);
  }

  /**
   * Backfills coordinates for a saved address that has none (and, with
   * `persist:false`, locates a typed/edited address whose form was destroyed
   * mid-search — P1-1 #1850), so a
   * distance-priced shipping method quotes against a real point instead of
   * silently bailing (`calculateShippingCost` requires `a?.city` and only
   * sends lat/lng when finite — an address book entry saved before this
   * feature existed has neither). Mirrors the ecommerce checkout's own
   * `ensureSavedAddressCoords`: forward-geocodes through the backend proxy
   * (never Nominatim/Google directly) using the address's own city/state,
   * then best-effort persists the result back to the address book so the
   * next load skips this call entirely. Failures are silent — the address
   * simply stays without coords, exactly as it already could before this
   * feature existed; this never blocks the quote or the sale.
   */
  private ensureSavedAddressCoords(
    id: number | null,
    address: AddressPayload,
    opts?: { persist?: boolean },
  ): void {
    // Tarifa fija (o método aún sin elegir): no se geocodifica nada.
    if (!this.requiresMapPoint()) return;
    if (address.latitude != null && address.longitude != null &&
      Number.isFinite(address.latitude) && Number.isFinite(address.longitude)) return;
    if (!address.address_line1 || !address.city) return;
    const persist = opts?.persist !== false;
    if (this.savedAddressGeocode?.id === id && this.savedAddressGeocode.persist === persist) return;
    this.cancelSavedAddressGeocode();
    this.locatingAddress.set(true);
    const country = (address.country_code ?? '').trim().toUpperCase();
    const query = !country || country === 'CO'
      ? [address.address_line1, address.city, 'Colombia'].filter(Boolean).join(', ')
      : [address.address_line1, address.city, address.state_province].filter(Boolean).join(', ');
    const sub = this.geocodingService.forward(query, {
      city: address.city || undefined,
      state: address.state_province || undefined,
    }).pipe(
      timeout({ first: PosShippingStepComponent.SAVED_ADDRESS_GEOCODE_TIMEOUT_MS }),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe({
      next: (res) => {
        this.finishSavedAddressGeocode();
        if (res?.lat == null || res?.lng == null) return;
        // 'area' = city/neighbourhood centroid — NOT a resolved point (GAP 1,
        // 2026-09-27, mirrors the ecommerce checkout's own
        // `ensureSavedAddressCoords` and commit 28947e899). Never persisted:
        // writing a centroid into the customer's saved address would poison
        // it permanently. Leaving `latitude`/`longitude` untouched keeps
        // `hasResolvedLocation()` false, so the cashier marks the map
        // instead of silently charging/shipping from a city centroid.
        if (res.precision === 'area') return;
        // The cashier may have switched to a different address while the
        // request was in flight — never apply a stale geocode result.
        if (this.addressId() !== id) return;
        const current = this.address();
        const typed = opts?.persist === false;
        // The cashier edited this address in place meanwhile: applying the
        // result would rehydrate the form with the saved text and wipe what
        // was typed. Discard it; the edited address locates on its own.
        // Una dirección escrita solo se descarta si cambió lo que la ubica
        // (teléfono, complemento o código postal no la mueven).
        if (typed
          ? (!current || this.locationKey(current) !== this.locationKey(address) || this.hasCoords(current))
          : this.addressKey(current) !== this.addressKey(address)) return;
        // El método vigente ya no cobra por distancia (p. ej. se fijó sin
        // pasar por `selectShippingMethod`): el punto no cambia el precio y
        // aplicarlo reabriría «Calculando envío…». Se descarta; un método
        // por distancia vuelve a buscarla.
        if (!this.requiresMapPoint()) return;
        const updated: AddressPayload = {
          ...(typed ? current! : address), latitude: res.lat, longitude: res.lng,
          geocode_precision: res.precision ?? null,
          ...(typed ? { has_location: true } : {}),
        };
        this.address.set(updated);
        this.coordsLocationKey = this.locationKey(updated);
        // Una guardada editada a mano (persist:false) o la de una orden
        // existente conserva su `initialAddress`: es la referencia de
        // `freeAddressEdited`.
        if (!typed || this.isNewTypedAddress()) this.initialAddress.set(updated);
        this.addressGeocodePrecision.set(res.precision ?? null);
        this.invalidateQuote();
        if (!this.manualCostOverride() && !this.isPickupMethod()) this.isCalculatingShipping.set(true);
        // Dirección escrita a mano (nueva o editada): el texto no está en la
        // libreta, así que sus coordenadas nunca se guardan ahí.
        if (id == null || opts?.persist === false) return;
        // Best-effort: a failed PATCH just means the next load re-geocodes.
        this.customersService.updateCustomerAddress(id, {
          latitude: String(res.lat),
          longitude: String(res.lng),
        }).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
          error: (err) => console.error('updateCustomerAddress (coords backfill) failed', err),
        });
      },
      error: () => this.finishSavedAddressGeocode(),
    });
    // A synchronous answer already finished (and cleared) it.
    if (this.locatingAddress()) this.savedAddressGeocode = { id, persist, sub };
  }

  /** The saved-address backfill answered (or failed / timed out). */
  private finishSavedAddressGeocode(): void {
    this.savedAddressGeocode = null;
    this.locatingAddress.set(false);
  }

  /** Drops the saved-address backfill in flight: its result never applies. */
  private cancelSavedAddressGeocode(): void {
    // La búsqueda de una dirección escrita se cancela (p. ej. tarifa fija):
    // la próxima llegada a «Costo» con un método por distancia la retoma.
    if (this.savedAddressGeocode && !this.savedAddressGeocode.persist) this.typedAddressLocatePending = true;
    this.savedAddressGeocode?.sub.unsubscribe();
    this.finishSavedAddressGeocode();
  }

  private toAddressPayload(address: PosCustomerAddress): AddressPayload {
    return {
      address_line1: address.address_line1 ?? null,
      address_line2: address.address_line2 ?? null,
      city: address.city ?? null,
      state_province: address.state_province ?? null,
      country_code: address.country_code ?? 'CO',
      postal_code: address.postal_code ?? null,
      phone_number: address.phone_number ?? this.cartState()?.customer?.phone ?? null,
      latitude: address.latitude != null && Number.isFinite(Number(address.latitude))
        ? Number(address.latitude) : null,
      longitude: address.longitude != null && Number.isFinite(Number(address.longitude))
        ? Number(address.longitude) : null,
    };
  }

  selectSavedAddress(id: number, opts?: { backfillCoordinates?: boolean }): void {
    const address = this.cartState()?.customer?.addresses?.find((a) => a.id === id);
    if (!address) return;
    if (id === this.addressId() && !this.freeAddressEdited() &&
      this.addressCustomerId() === (this.cartState()?.customer?.id ?? null)) return;
    this.invalidateQuote();
    this.manualAddressLocating.set(false);
    this.manualCostOverride.set(false);
    this.shippingRateId.set(null);
    const payload = this.toAddressPayload(address);
    this.isCalculatingShipping.set(!this.isPickupMethod() && !this.cachedFixedQuote(payload));
    this.shippingEdited.set(true);
    this.freeAddressEdited.set(false);
    this.addressEditing.set(false);
    this.setAddress(payload, id);
    this.savedAddressBackfillAllowed = opts?.backfillCoordinates !== false;
    if (this.savedAddressBackfillAllowed) this.ensureSavedAddressCoords(id, payload);
    // Una dirección guardada distinta puede resultar igual de incompleta;
    // reabre el formulario precargado en vez de dejar el resumen sin salida.
    this.addressEditing.set(!this.addressValid());
  }

  /** Tap on a saved address of the customer (programmatic selections do not emit). */
  onSavedAddressTap(id: number): void {
    this.selectSavedAddress(id);
    this.addressByHand.set(true);
    this.selectionMade.emit();
  }

  /** Opens a saved-address editor without persisting a change just by opening it. */
  editSavedAddress(id: number): void {
    const customer = this.cartState()?.customer;
    if (!customer?.addresses?.some((saved) => saved.id === id)) return;

    // Preserve in-progress edits when the current saved address is already open.
    if (this.addressId() !== id || this.addressCustomerId() !== (customer.id ?? null)) {
      this.selectSavedAddress(id, { backfillCoordinates: false });
      this.addressByHand.set(true);
    }
    this.addressEditing.set(true);
    if (!this.detailsInCliente()) this.goToShipSubStep(1);
  }

  onAddressChange(payload: AddressPayload, formDirty = this.addressForm()?.form.dirty ?? true): void {
    // QUI-1312 — mover solo el punto de una dirección precargada no marca el
    // formulario como editado: sin esto el punto corregido se perdía.
    formDirty ||= !!payload.pin_confirmed &&
      (this.isNewTypedAddress() || (this.addressForOrderOnly() && !this.originalShipping())) &&
      this.hasCoords(payload) && !this.sameCoords(payload, this.address());
    // Country/municipality lookup and initial form hydration also emit. Only
    // a dirty form opened deliberately can author an existing order's address.
    if (this.originalShipping() &&
      (!this.addressEditing() || !formDirty)) return;
    if (!formDirty) return;
    // Editing the street or geography of a saved address that is still being
    // located: the form locates the new text itself, the old search no longer
    // counts (a phone-only edit lets it finish; its result is then discarded).
    if (this.savedAddressGeocode && this.locationKey(payload) !== this.locationKey(this.address())) {
      this.cancelSavedAddressGeocode();
    }
    this.invalidateQuote();
    // Coordenadas nuevas (búsqueda del formulario o pin): pertenecen a este
    // texto. Mismas coordenadas con otro texto: siguen siendo las de antes.
    // Si una búsqueda devuelve exactamente el mismo punto para otro texto, se
    // trata como viejo a propósito: al salir de «Dirección» el POS lo vuelve a
    // ubicar (unos segundos más de «Calculando…», nunca un cobro con un punto
    // que quizá no es de este texto).
    if (!this.hasCoords(payload)) this.coordsLocationKey = null;
    else if (!this.sameCoords(payload, this.address())) this.coordsLocationKey = this.locationKey(payload);
    this.address.set(payload);
    this.addressByHand.set(true);
    this.addressGeocodePrecision.set(payload.geocode_precision ?? null);
    this.addressPinConfirmed.set(!!payload.pin_confirmed);
    if (!this.manualCostOverride() && !this.isPickupMethod()) {
      this.isCalculatingShipping.set(!this.cachedFixedQuote(payload));
    }
    if (formDirty) {
      this.shippingEdited.set(true);
      this.freeAddressEdited.set(this.addressKey(payload) !== this.addressKey(this.initialAddress()));
    }
  }

  /**
   * Includes lat/lng so a coords-only change (pin moved, or a re-geocode
   * that resolved a new point without touching any text field) counts as an
   * edit against an existing order's original address — otherwise
   * `hasShippingChanges()` would stay false and the shipping-cost recompute
   * effect (gated by `!original || edited`) would never re-quote a
   * distance-priced method after the coordinates changed.
   */
  private addressKey(address: AddressPayload | null): string {
    const norm = (value: unknown) => String(value ?? '').trim().toLocaleLowerCase();
    const coord = (value: number | null | undefined) =>
      value != null && Number.isFinite(value) ? value.toFixed(6) : '';
    return JSON.stringify([
      address?.address_line1, address?.address_line2, address?.city,
      address?.state_province, address?.country_code ?? 'CO', address?.postal_code,
      address?.phone_number,
    ].map(norm).concat([coord(address?.latitude), coord(address?.longitude)]));
  }

  private hasCoords(address: AddressPayload | null | undefined): boolean {
    return !!address && Number.isFinite(address.latitude) && Number.isFinite(address.longitude);
  }

  private sameCoords(a: AddressPayload | null | undefined, b: AddressPayload | null | undefined): boolean {
    return this.hasCoords(a) && this.hasCoords(b) &&
      a!.latitude === b!.latitude && a!.longitude === b!.longitude;
  }

  /** Text fields that decide where the address is (what gets geocoded). */
  private locationKey(address: AddressPayload | null): string {
    const norm = (value: unknown) => String(value ?? '').trim().toLocaleLowerCase();
    return JSON.stringify([
      address?.address_line1, address?.city, address?.state_province, address?.country_code ?? 'CO',
    ].map(norm));
  }

  /**
   * Hotfix pos-direccion-cliente (H1): sin destino cotizable no queda ningún
   * resultado de una cotización anterior (costo, tarifa). El envío vuelve a
   * «Por definir» hasta que haya dirección y una cotización nueva.
   */
  private resetQuoteResult(): void {
    this.calculatedShippingCost.set(null);
    this.shippingRateId.set(null);
    if (!this.manualCostOverride()) this.shippingCost.set(0);
  }

  /** Apaga el precio a mano (pensado para otro cliente/destino). */
  private clearManualPrice(): void {
    this.manualQuoteGeneration++;
    this.manualPriceAwaitingValue.set(false);
    this.manualCostOverride.set(false);
    this.manualShippingPrice.set(0);
    this.manualQuotedShippingTax.set(null);
    this.manualShippingReason.set('');
  }

  /**
   * Hotfix pos-direccion-cliente (H2): la dirección guardada en vista es de
   * otro cliente (el carrito ya cambió y la hidratación todavía no corrió).
   */
  addressBelongsToOtherCustomer(): boolean {
    return this.addressId() != null &&
      this.addressCustomerId() !== (this.cartState()?.customer?.id ?? null);
  }

  private invalidateQuote(preserveBreakdown = false): void {
    this.quoteGeneration++;
    this.rejectedRateId = null;
    this.isCalculatingShipping.set(false);
    this.quoteError.set(null);
    this.quoteServerFailed.set(false);
    if (!preserveBreakdown) {
      this.quotedShippingTax.set(null);
      this.manualQuotedShippingTax.set(null);
      this.rateOptions.set([]);
    }
  }

  /**
   * `locatingChange` del formulario de dirección escrita a mano. Mientras es
   * `true` el envío cuenta como «calculando»; al volver a `false` el aviso
   * «sin ubicar» solo sale si la dirección quedó sin coordenadas. El tope
   * vive en el formulario (`locatingTimeoutMs`).
   */
  onAddressLocatingChange(locating: boolean): void {
    this.manualAddressLocating.set(locating);
    // El formulario volvió a ubicar la dirección por su cuenta.
    if (locating) this.typedAddressLocatePending = false;
  }

  onAddressValidChange(valid: boolean): void {
    this.addressValid.set(valid);
  }

  /**
   * First delivery detail still missing beside Cliente, or null when the
   * method (and, for delivery, a complete address) is answered.
   */
  missingDeliveryDetail(): 'shipping-method' | 'address' | null {
    // Historical orders keep their original destination when nothing was
    // edited, even if that snapshot cannot be hydrated into today's form.
    if (this.originalShipping() && !this.hasShippingChanges() && !this.customerChanged()) {
      return null;
    }
    if (!this.selectedShippingMethod()) return 'shipping-method';
    if (this.requiresAddress() && (!this.addressValid() ||
      !this.address()?.address_line1 || !this.address()?.city ||
      // H2 — una dirección de otro cliente nunca responde el domicilio.
      this.addressBelongsToOtherCustomer())) {
      return 'address';
    }
    return null;
  }

  /** R3 — silent check: the delivery details beside Cliente are complete. */
  deliveryDetailsComplete(): boolean {
    return this.missingDeliveryDetail() === null;
  }

  /** Gate the delivery details while the cashier is still beside Cliente. */
  validateDetailsForCliente(): boolean {
    const missing = this.missingDeliveryDetail();
    if (missing === 'shipping-method') {
      this.flashDeliveryDetail('shipping-method', 'Selecciona cómo llegará el pedido');
      return false;
    }
    if (missing === 'address') {
      this.showAddressErrors.set(true);
      this.flashDeliveryDetail('address', 'Completa la dirección de entrega');
      return false;
    }
    return true;
  }

  /**
   * R3 — a tap left the delivery details incomplete: highlight the part
   * that is missing (no error text, no red fields). Errors stay for an explicit
   * «Continuar» / Enter ({@link validateDetailsForCliente}, {@link flashValidation}).
   */
  revealMissingDetail(): void {
    const section = this.detailsInCliente()
      ? this.missingDeliveryDetail()
      : this.getFirstValidationError()?.section ?? null;
    if (!section) return;
    this.flashDeliveryDetail(section, '');
  }

  /** A new destination must not mutate the customer's selected saved address. */
  beginNewAddress(): void {
    this.invalidateQuote();
    // The saved address's pending location (cancelled in `setAddress`) and
    // any previous «locating» stop counting; the new form reports its own.
    this.manualAddressLocating.set(false);
    this.addressEditing.set(true);
    this.shippingEdited.set(true);
    this.freeAddressEdited.set(true);
    this.shippingRateId.set(null);
    this.setAddress(null, null);
    this.initialAddress.set({
      address_line1: null, address_line2: null, city: null,
      state_province: null, country_code: 'CO', postal_code: null,
      phone_number: this.cartState()?.customer?.phone ?? null,
      latitude: null, longitude: null,
    });
  }

  private flashDeliveryDetail(section: FlashSection, message: string): void {
    this.flashSection.set(section);
    this.flashMessage.set(message);
    if (this.flashTimeout) clearTimeout(this.flashTimeout);
    this.flashTimeout = setTimeout(() => {
      this.flashSection.set(null);
      this.flashMessage.set('');
    }, 3000);
  }

  /**
   * Intenta avanzar un sub-paso dentro del paso Envío:
   *  - Método (0) → Dirección (1) si requiresAddress(), o Costo (1) si pickup.
   *  - Dirección (1) → Costo (2), validando la dirección primero.
   *  - Costo (terminal) → devuelve true para que el shell avance a Cobro.
   */
  attemptNextSubStep(): boolean {
    if (this.detailsInCliente()) return true;
    if (this.originalShipping() && !this.hasShippingChanges() && !this.customerChanged()) return true;
    const current = this.shipSubStep();
    if (current === 0) {
      if (!this.selectedShippingMethod()) {
        this.flashValidation();
        return false;
      }
      this.goToShipSubStep(1);
      return false;
    }

    if (this.requiresAddress() && current === 1) {
      const a = this.address();
      if (!a?.address_line1 || !a?.city || !this.addressValid()) {
        this.showAddressErrors.set(true);
        this.flashSection.set('address');
        this.flashMessage.set('Completa la dirección de entrega');
        if (this.flashTimeout) clearTimeout(this.flashTimeout);
        this.flashTimeout = setTimeout(() => {
          this.flashSection.set(null);
          this.flashMessage.set('');
        }, 3000);
        return false;
      }
      this.goToShipSubStep(2);
      return false;
    }

    // Costo sub-step reached (terminal for shipping)
    return true;
  }

  /**
   * Retrocede un sub-paso dentro del paso Envío si no está en el primero (0).
   * Devuelve true si retrocedió internamente, false si ya estaba en 0 (el shell maneja).
   */
  attemptPrevSubStep(): boolean {
    if (this.detailsInCliente()) return false;
    if (this.shipSubStep() > 0) {
      this.goToShipSubStep(this.shipSubStep() - 1);
      return true;
    }
    return false;
  }

  getShippingIcon(type: string): string {
    const iconMap: Record<string, string> = {
      own_fleet: 'bike',
      carrier: 'truck',
      pickup: 'store',
      custom: 'settings',
      third_party_provider: 'truck',
    };
    return iconMap[type] || 'truck';
  }

  private calculateShippingCost(): void {
    // Volver a cotizar lo mismo (p. ej. «Reintentar») no olvida la elección.
    const rejectedRateId = this.rejectedRateId;
    this.invalidateQuote();
    this.rejectedRateId = rejectedRateId;
    const generation = this.quoteGeneration;
    const method = this.selectedShippingMethod();
    if (!method || !this.cartState()?.items?.length) return;

    let quote$: Observable<PosShippingOption[]>;
    if (method.type === 'pickup') {
      quote$ = this.shippingService.quotePickupShipping(method.id);
    } else {
      // Tarifa fija sin dirección todavía: la ciudad de cobertura de la tienda
      // ya decide el valor (hotfix pos-cliente), se muestra de una vez.
      const typed = this.address()?.city ? this.address() : null;
      const preview = typed ? null : this.fixedRatePreviewForMethod(method);
      const a = typed ?? preview;
      if (!a?.city) {
        // H1 — sin dirección no queda la cotización de un destino anterior.
        this.resetQuoteResult();
        return;
      }
      // A distance-priced method must never quote/default a rate without
      // coordinates; a fixed-rate method quotes its zone from the address.
      if (!this.hasQuotableLocation()) {
        this.calculatedShippingCost.set(null);
        this.shippingRateId.set(null);
        if (!this.manualCostOverride()) this.shippingCost.set(0);
        return;
      }
      const items = this.quoteItems();
      const fixed = this.fixedRateApplies(method) ? this.fixedQuoteKey(a, items) : null;
      const cached = fixed != null ? this.fixedQuoteResults.get(fixed) : undefined;
      if (cached) {
        // Hotfix pos-cliente — tarifa fija ya cotizada: sin «Calculando…».
        this.applyQuoteOptions(method, cached);
        return;
      }
      if (preview && this.rejectedRateId == null) {
        // La precarga de la ciudad de cobertura sigue en vuelo (o falló): al
        // llegar se aplica sola; sin ella el valor espera a la dirección.
        // Tras un rechazo no hay precarga en camino: se vuelve a pedir abajo.
        this.resetQuoteResult();
        return;
      }
      quote$ = (fixed != null ? this.fixedQuote$(a, items) : null) ??
        this.shippingService.calculateShipping(items, {
          country_code: a.country_code || 'CO', city: a.city,
          state_province: a.state_province || undefined,
          municipality_code: a.municipality_code || undefined,
          address_line1: a.address_line1 || undefined,
          postal_code: a.postal_code || undefined,
          ...(a.latitude != null && a.longitude != null &&
            Number.isFinite(a.latitude) && Number.isFinite(a.longitude)
            ? { latitude: a.latitude, longitude: a.longitude }
            : {}),
        });
    }

    this.isCalculatingShipping.set(true);
    quote$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (options) => {
        if (generation !== this.quoteGeneration) return;
        this.applyQuoteOptions(method, options);
      },
      error: (error) => {
        if (generation !== this.quoteGeneration) return;
        this.isCalculatingShipping.set(false);
        this.calculatedShippingCost.set(null);
        this.shippingRateId.set(null);
        // P3 r2 — «Reintentar» solo cuando reintentar puede cambiar algo:
        // red caída (0), timeout/limitación (408/429) o fallo del servidor
        // (5xx). Un 4xx de negocio se trata como «sin cobertura».
        const status = Number((error as { status?: unknown } | null)?.status ?? 0);
        this.quoteServerFailed.set(status === 0 || status === 408 || status === 429 || status >= 500);
        this.quoteError.set(parseApiError(error).userMessage || (method.type === 'pickup'
          ? 'No se pudo cotizar la tarifa de recogida en tienda.'
          : 'No se pudo cotizar el método seleccionado. Intenta de nuevo.'));
      },
    });
  }

  /** Resultado de una cotización (HTTP o ya resuelta) sobre el método elegido. */
  private applyQuoteOptions(method: PosShippingMethod, options: PosShippingOption[]): void {
    this.isCalculatingShipping.set(false);
    // B6 — el backend devuelve TODAS las tarifas del método (zona/tipo
    // variados), no solo una. Antes `.find` se quedaba con la primera y
    // descartaba el resto; ahora se conservan todas para el selector y
    // se preselecciona la tarifa que el cajero tenía al rechazarse el cobro,
    // la original (si sigue vigente) o la primera.
    const matches = options.filter((o) => o.method_id === method.id);
    this.rateOptions.set(matches);
    const rejectedRateId = this.rejectedRateId;
    this.rejectedRateId = null;
    if (matches.length > 0) {
      const original = this.originalShipping();
      const byRate = (rateId: number | null | undefined) =>
        rateId != null ? matches.find((o) => (o.rate_id ?? o.id) === rateId) : undefined;
      this.applyRateSelection(
        byRate(rejectedRateId) ?? byRate(original?.shippingRateId) ?? matches[0],
      );
    } else {
      this.calculatedShippingCost.set(null);
      this.shippingRateId.set(null);
      if (method.type === 'pickup' && !this.manualCostOverride()) this.shippingCost.set(0);
      this.quoteError.set(method.type === 'pickup'
        ? 'No hay tarifa activa para recoger en tienda'
        : `No hay una tarifa disponible para "${method.name}".`);
    }
  }

  // ── Hotfix pos-cliente · tarifa fija inmediata ───────────────────────────
  /** Líneas del carrito tal como las cotiza el backend. */
  private quoteItems(): Array<{ product_id: number; quantity: number; price: number }> {
    return (this.cartState()?.items ?? []).filter((item) => item.itemType !== 'custom')
      .map((item) => ({
        product_id: parseInt(item.product.id), quantity: item.quantity, price: item.totalPrice,
      }));
  }

  /** El método elegido cotiza tarifa fija y la tienda no cobra por distancia. */
  private fixedRateApplies(method: PosShippingMethod | null = this.selectedShippingMethod()): boolean {
    return !!method && method.type !== 'pickup' && method.distance_pricing_enabled === false &&
      this.storeFixedRateOnly();
  }

  /**
   * Destino con el que se cotiza la tarifa fija antes de tener dirección: el
   * único municipio que cubre la tienda (`address-scope`). Sin cobertura de
   * un solo municipio el valor depende de la dirección y se espera a ella.
   */
  private fixedRatePreviewDestination(): AddressPayload | null {
    const scope = this.addressScope()?.single_municipality;
    if (!scope) return null;
    return {
      address_line1: null, address_line2: null, city: scope.city,
      state_province: scope.state_province, country_code: scope.country_code || 'CO',
      postal_code: null, phone_number: null, latitude: null, longitude: null,
    };
  }

  private fixedRatePreviewForMethod(method: PosShippingMethod): AddressPayload | null {
    return this.fixedRateApplies(method) ? this.fixedRatePreviewDestination() : null;
  }

  /**
   * Clave de una cotización de tarifa fija: lo único que la decide es la zona
   * (país, departamento, ciudad, código postal) y el carrito (tarifas por
   * monto). La calle y el punto no cambian el valor sin cobro por distancia.
   */
  private fixedQuoteKey(
    a: Pick<AddressPayload, 'city' | 'state_province' | 'country_code' | 'postal_code'>,
    items: Array<{ product_id: number; quantity: number; price: number }>,
  ): string {
    const norm = (value: unknown) => String(value ?? '').trim().toLocaleLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    return JSON.stringify([
      norm(a.country_code || 'CO'), norm(a.state_province), norm(a.city), norm(a.postal_code),
      items.map((i) => [i.product_id, i.quantity, i.price]),
    ]);
  }

  /**
   * La cotización de tarifa fija ya resuelta para el destino que se va a
   * cotizar (la dirección dada o la actual; sin ella, la ciudad de cobertura).
   */
  private cachedFixedQuote(address: AddressPayload | null = this.address()): PosShippingOption[] | null {
    if (!this.fixedRateApplies()) return null;
    const destination = address?.city ? address : this.fixedRatePreviewDestination();
    if (!destination?.city) return null;
    return this.fixedQuoteResults.get(this.fixedQuoteKey(destination, this.quoteItems())) ?? null;
  }

  /** Una sola petición por destino + carrito; su resultado queda en caché. */
  private fixedQuote$(
    a: AddressPayload,
    items: Array<{ product_id: number; quantity: number; price: number }>,
  ): Observable<PosShippingOption[]> | null {
    if (!a.city) return null;
    const key = this.fixedQuoteKey(a, items);
    const inFlight = this.fixedQuoteRequests.get(key);
    if (inFlight) return inFlight;
    if (this.fixedQuoteResults.has(key)) return null;
    // Mismo cuerpo que cualquier cotización (la calle y un punto marcado
    // viajan por trazabilidad); el backend no los usa sin cobro por distancia.
    const request$ = this.shippingService.calculateShipping(items, {
      country_code: a.country_code || 'CO', city: a.city,
      state_province: a.state_province || undefined,
      municipality_code: a.municipality_code || undefined,
      address_line1: a.address_line1 || undefined,
      postal_code: a.postal_code || undefined,
      ...(this.hasCoords(a) ? { latitude: a.latitude!, longitude: a.longitude! } : {}),
    }).pipe(
      tap({
        next: (options) => {
          this.fixedQuoteResults.set(key, options);
          this.fixedQuoteRequests.delete(key);
        },
        error: () => this.fixedQuoteRequests.delete(key),
      }),
      shareReplay({ bufferSize: 1, refCount: false }),
    );
    this.fixedQuoteRequests.set(key, request$);
    return request$;
  }

  /** B6 — aplica una tarifa (de la cotización) al costo/impuesto/tarifa activos. */
  private applyRateSelection(option: PosShippingOption): void {
    this.calculatedShippingCost.set(option.cost);
    this.shippingRateId.set(option.rate_id ?? option.id);
    this.quotedShippingTax.set(toQuotedShippingTax(option));
    if (!this.manualCostOverride()) this.shippingCost.set(option.cost);
  }

  /** B6 — el cajero cambia de tarifa en el selector (solo visible con 2+ opciones). */
  onRateSelected(rateId: string | number | null): void {
    if (rateId == null) return;
    const option = this.rateOptions().find(
      (o) => (o.rate_id ?? o.id) === Number(rateId),
    );
    if (!option) return;
    this.applyRateSelection(option);
    this.selectionMade.emit();
  }

  /** Explicitly enables a no-rate override; it is never selected by default. */
  useCustomShippingRate(): void {
    if (!this.canOverridePrice() || this.customShippingRateBlockReason()) return;
    this.invalidateQuote();
    this.manualQuoteGeneration++;
    this.manualPriceAwaitingValue.set(true);
    this.manualCostOverride.set(true);
    this.manualShippingPrice.set(0);
    this.calculatedShippingCost.set(null);
    this.shippingRateId.set(null);
    this.shippingCost.set(0);
    this.manualQuotedShippingTax.set(null);
    this.shippingEdited.set(true);
  }

  /**
   * P1-3 — «Reintentar» del aviso de Cobro tras un fallo del servidor: vuelve
   * a pedir la cotización con el mismo método y dirección (re-elegirlos no
   * recotiza porque no cambiaron).
   */
  retryQuote(): void {
    if (this.manualCostOverride()) return;
    this.calculateShippingCost();
  }

  /**
   * El cobro o el borrador se rechazó por el envío (`client_shipping_cost`): las
   * tarifas fijas guardadas ya no valen. Se borran y se vuelve a cotizar con
   * la misma tarifa elegida (la recogida en tienda no la conserva); un precio
   * puesto a mano o el envío original de la orden no se tocan.
   */
  requoteRejectedShipping(error: unknown): void {
    const details = (error as { details?: unknown } | null)?.details;
    if (!details || typeof details !== 'object' || !('client_shipping_cost' in details)) return;
    this.fixedQuoteResults.clear();
    this.fixedQuoteRequests.clear();
    if (this.manualCostOverride()) return;
    if (this.originalShipping() && !this.hasShippingChanges()) return;
    if (!this.isPickupMethod()) this.rejectedRateId = this.shippingRateId() ?? this.rejectedRateId;
    this.calculateShippingCost();
  }

  /** Leaves custom mode and explicitly asks for a fresh configured quote. */
  useAutomaticShippingRate(): void {
    if (!this.manualCostOverride() || this.shippingRateId() != null) return;
    this.manualQuoteGeneration++;
    this.invalidateQuote();
    this.manualCostOverride.set(false);
    this.manualShippingPrice.set(0);
    this.manualQuotedShippingTax.set(null);
    this.calculatedShippingCost.set(null);
    this.shippingCost.set(0);
    this.shippingEdited.set(true);

    // The existing signal effect recalculates changed/new orders. An untouched
    // historical snapshot also needs a quote after an explicit return to auto.
    if (this.originalShipping() && !this.hasShippingChanges()) {
      this.calculateShippingCost();
    }
  }

  toggleManualCost(): void {
    if (!this.canOverridePrice() && !this.manualCostOverride()) return;
    // Keep the selected automatic quote so switching back restores its gross.
    this.invalidateQuote(true);
    this.manualPriceAwaitingValue.set(false);
    this.manualCostOverride.update((value) => !value);
    const calc = this.calculatedShippingCost();
    if (this.manualCostOverride()) {
      const option = this.rateOptions().find((o) => (o.rate_id ?? o.id) === this.shippingRateId());
      this.manualShippingPrice.set(option?.tax_is_inclusive === false
        ? (option.base ?? option.cost) : (option?.cost ?? this.shippingCost()));
      this.quoteManualCost();
    } else {
      this.manualQuotedShippingTax.set(null);
      if (calc !== null) {
        this.shippingCost.set(calc);
      } else {
        this.manualShippingPrice.set(0);
        this.shippingCost.set(0);
      }
    }
    this.shippingEdited.set(true);
  }

  onManualReasonInput(event: Event): void {
    this.manualShippingReason.set((event.target as HTMLInputElement).value.slice(0, 255));
  }

  /** Precio a mano (y su motivo opcional) para el cobro o el borrador. */
  private manualPricePayload(): { manualShippingPrice?: number; manualShippingReason?: string } {
    if (!this.manualCostOverride()) return {};
    const reason = this.manualShippingReason().trim();
    return {
      manualShippingPrice: this.manualShippingPrice(),
      ...(reason ? { manualShippingReason: reason } : {}),
    };
  }

  onShippingCostChange(value = this.shippingCost()): void {
    if (!this.canOverridePrice()) return;
    this.manualPriceAwaitingValue.set(false);
    this.manualShippingPrice.set(Number(value));
    this.manualCostOverride.set(true);
    this.shippingEdited.set(true);
    this.quoteManualCost();
  }

  private quoteManualCost(): void {
    this.invalidateQuote(true);
    this.manualQuotedShippingTax.set(null);
    const generation = ++this.manualQuoteGeneration;
    const amount = this.manualShippingPrice();
    const rateId = this.shippingRateId();
    const methodId = this.selectedShippingMethod()?.id;
    if (!this.isValidManualShippingAmount(amount)) {
      this.quoteError.set('Ingresa un costo de envío válido.');
      return;
    }
    // No applicable rate: retain the historical no-tax manual path, visibly
    // labelled in the wizard instead of pretending the amount inherits IVA.
    if (!rateId || !methodId) {
      this.shippingCost.set(amount);
      return;
    }
    this.isCalculatingShipping.set(true);
    this.shippingService.quoteManualShipping(methodId, rateId, amount)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (quote) => {
          if (generation !== this.manualQuoteGeneration || !this.manualCostOverride()) return;
          this.isCalculatingShipping.set(false);
          this.shippingCost.set(quote.shipping_cost);
          this.manualQuotedShippingTax.set(toQuotedShippingTax(quote));
        },
        error: (error) => {
          if (generation !== this.manualQuoteGeneration || !this.manualCostOverride()) return;
          this.isCalculatingShipping.set(false);
          this.quoteError.set(parseApiError(error).userMessage ||
            'No se pudo calcular el impuesto del envío. Inténtalo nuevamente.');
        },
      });
  }

  navigateToShippingSettings(): void {
    this.router.navigate(['/admin/settings/shipping']);
  }

  // ── Validation ────────────────────────────────────────────────────────────
  private getFirstValidationError(): { section: FlashSection; message: string } | null {
    const method = this.selectedShippingMethod();
    if (!method || method.is_active === false || (this.methodsLoaded() &&
      !this.shippingMethods().some((m) => m.id === method.id && m.is_active !== false))) {
      return { section: 'shipping-method', message: this.missingShippingMethodReason() ?? 'Selecciona un método de envío activo' };
    }
    if (this.isCalculatingShipping()) {
      return { section: 'shipping-method', message: 'Espera a que termine el cálculo del envío' };
    }
    if (this.quoteError()) {
      return { section: 'shipping-method', message: this.quoteError()! };
    }
    const original = this.originalShipping();
    const untouchedPickupSnapshot = this.isPickupMethod() && !!original &&
      (original.deliveryType === 'pickup' || original.shippingMethod?.type === 'pickup') &&
      original.shippingMethodId === method.id && !this.hasShippingChanges();
    const explicitCustomRateWithoutTable = this.manualCostOverride() && !this.shippingRateId();
    if (this.isPickupMethod() && !this.shippingRateId() &&
      !untouchedPickupSnapshot && !explicitCustomRateWithoutTable) {
      return { section: 'shipping-method', message: 'Selecciona una tarifa activa para recoger en tienda' };
    }
    // Requirement 3 (coordinator, 2026-09; owner decision 2026-10): an
    // explicit custom rate is a manual price independent of distance, so it
    // does not need a resolved map location (a valid address, checked below,
    // is enough). Automatic distance-priced rates still require the resolved
    // location; fixed-rate methods never do (hotfix envío tarifa fija).
    if (!this.hasQuotableLocation() && !explicitCustomRateWithoutTable) {
      return { section: 'address', message: 'Marca la ubicación en el mapa para calcular el envío' };
    }
    if (!Number.isFinite(this.shippingCost()) || this.shippingCost() < 0) {
      return { section: 'shipping-method', message: 'Ingresa un costo de envío válido' };
    }
    if (this.manualCostOverride() && !this.isValidManualShippingAmount(this.manualShippingPrice())) {
      return { section: 'shipping-method', message: 'Ingresa un costo de envío válido' };
    }
    if (this.requiresAddress()) {
      const a = this.address();
      if (!a?.address_line1 || !a?.city || !this.addressValid()) {
        return { section: 'address', message: 'Completa la dirección de envío' };
      }
    }
    if (!this.cartState()?.customer && !this.customerAlias().trim()) {
      return { section: 'customer', message: 'Indica un cliente o un nombre de referencia' };
    }
    return null;
  }

  /** Public: run validation and flash the first offending section (used when the
   *  shell routes the operator here without a valid shipping config). */
  flashValidation(): void {
    const error = this.getFirstValidationError();
    if (!error) return;
    this.flashSection.set(error.section);
    this.flashMessage.set(error.message);
    if (this.flashTimeout) clearTimeout(this.flashTimeout);
    this.flashTimeout = setTimeout(() => {
      this.flashSection.set(null);
      this.flashMessage.set('');
    }, 3000);
  }

  // ── Execution (shell-driven) ──────────────────────────────────────────────
  /**
   * Builds the shipping order and processes it via `processShippingSale`.
   *
   * @param paymentSubmit the collector's payload (siempre presente). `contado` →
   *   un `PaymentRequest` cobrado por `totalWithShipping`; para `cash_on_delivery`
   *   el request lleva el `store_payment_method_id` del método ON_DELIVERY y el
   *   processor backend devuelve 'pending' (orden `pending_payment`). `credito` →
   *   un `creditConfig` plan.
   *
   * Limitation: the legacy `processShippingSale` credit path only models a
   * financed installment plan. A `credito` submit whose `credit.type === 'free'`
   * (fiado libre) is still forwarded through this same installment-shaped
   * `creditConfig` — the free-vs-installments distinction is NOT preserved for
   * delivery orders (unlike the pickup Cobro step). This is deliberate: the
   * route settlement (`route-flow`) only lets a driver deliver with a pending
   * balance when the order is `installments`, so sending `free` here would make
   * the planilla demand the full collection. Changing that rule is a separate
   * decision (QUI-1159 review, P1-1).
   *
   * QUI-1159 — the initial payment travels with its destination account when it
   * was a bank transfer.
   */
  execute(paymentSubmit: PaymentSubmit): void {
    if (this.isProcessing()) return;

    if (!this.canConfirm()) {
      this.flashValidation();
      return;
    }

    const cart = this.cartState();
    const method = this.selectedShippingMethod();
    if (!cart || !method) return;

    this.isProcessing.set(true);

    const deliveryType = this.resolveDeliveryType(method);

    const a = this.address();
    const shippingAddress = this.buildShippingAddress();

    let paymentRequest: PaymentRequest | null = null;
    let creditConfig: ShippingCreditConfig | undefined = undefined;

    if (paymentSubmit.mode === 'contado') {
      // Siempre se ejecuta con el pago del collector (incluye cash_on_delivery,
      // cuyo `method.id` es el store_payment_method_id del método ON_DELIVERY).
      paymentRequest = {
        orderId: 'ORDER_' + Date.now(),
        amount: this.totalWithShipping(),
        paymentMethod: paymentSubmit.method,
        cashReceived: paymentSubmit.amountReceived,
        reference: paymentSubmit.reference,
        // QUI-728 (E.1) — la cuenta de destino elegida en el collector viaja
        // también en la venta con envío; sin esto el pago por transferencia de
        // una venta a domicilio queda sin `payments.bank_account_id`.
        bank_account_id: paymentSubmit.bankAccountId,
        ...(paymentSubmit.tip != null && paymentSubmit.tip > 0
          ? {
              tip_amount: paymentSubmit.tip,
              tip_type: paymentSubmit.tipType ?? 'fixed',
              tip_value: paymentSubmit.tipValue ?? paymentSubmit.tip,
              ...(paymentSubmit.tipWaiterId != null
                ? { tip_waiter_id: paymentSubmit.tipWaiterId }
                : {}),
            }
          : {}),
      };
      // B11 — cobro multimétodo de contado: el collector ya excluye
      // cash_on_delivery de los tramos elegibles (`directMethods`), así que
      // ningún tramo aquí puede ser ON_DELIVERY. Con 2+ tramos se adjunta
      // `payments[]`; `processShippingSale` decide si lo envía en vez del
      // escalar (mismo patrón que `processSaleWithPayment`).
      // S5/S7 — a home reservation deposit (abono) travels as legs plus
      // `is_partial_payment`, even with one leg, like the counter sale.
      const isPartial = paymentSubmit.partial === true && !!paymentSubmit.legs?.length;
      if (isPartial) paymentRequest.is_partial_payment = true;
      if (paymentSubmit.legs && (paymentSubmit.legs.length >= 2 || isPartial)) {
        (paymentRequest as PaymentRequest & { payments?: PosPaymentLeg[] }).payments =
          toPosPaymentLegs(paymentSubmit.legs);
        if (paymentSubmit.legs.some((leg) => leg.methodType === 'wallet')) {
          const signature = JSON.stringify({
            customerId: cart.customer?.id ?? null,
            orderId: this.editingOrderId() ?? cart.linkedOrderId ?? null,
            items: cart.items.map((item) => [item.product.id, item.quantity, item.totalPrice]),
            shippingRateId: this.shippingRateId(), shippingCost: this.shippingCost(),
            legs: (paymentRequest as PaymentRequest & { payments?: PosPaymentLeg[] }).payments,
          });
          if (signature !== this.walletMultiAttemptSignature) {
            this.walletMultiAttemptSignature = signature;
            this.walletMultiAttemptKey = randomUuid();
          }
          paymentRequest.idempotencyKey = this.walletMultiAttemptKey ?? undefined;
        }
      }
    } else {
      // credito: build the installment-shaped plan (see limitation above).
      const credit = paymentSubmit.credit;
      creditConfig = credit
        ? {
            num_installments: credit.numInstallments,
            frequency: credit.frequency,
            first_installment_date: credit.firstInstallmentDate,
            interest_rate: credit.interestRate,
            initial_payment: credit.initialPayment,
            initial_payment_method_id: credit.initialPaymentMethodId,
            initial_payment_bank_account_id: credit.initialPaymentBankAccountId,
            initial_payment_reference: credit.initialPaymentReference,
          }
        : undefined;
    }

    this.persistAddressThenProcess(
      a,
      shippingAddress,
      deliveryType,
      paymentRequest,
      creditConfig,
    );
  }

  /** `pickup` retira en tienda; cualquier otro método es envío a domicilio. */
  private resolveDeliveryType(method: PosShippingMethod): string {
    return method.type === 'pickup' ? 'pickup' : 'home_delivery';
  }

  /** Snapshot de dirección que viaja con la orden (venta o borrador). */
  private buildShippingAddress(): PosShippingAddress {
    if (this.isPickupMethod()) {
      return {
        address_line1: 'Recogida en tienda',
        city: '',
        state_province: '',
        country_code: 'CO',
        recipient_name: this.customerDisplayName,
        recipient_phone: this.cartState()?.customer?.phone || '',
      };
    }
    const a = this.address();
    const coordinates = a && typeof a.latitude === 'number' && typeof a.longitude === 'number' &&
      Number.isFinite(a.latitude) && Number.isFinite(a.longitude) &&
      a.latitude >= -90 && a.latitude <= 90 && a.longitude >= -180 && a.longitude <= 180
      ? { latitude: a.latitude, longitude: a.longitude }
      : {};
    return {
      address_line1: a?.address_line1 || '',
      ...((this.customerAlias().trim() || this.addressForOrderOnly()) && a?.address_line2
        ? { address_line2: a.address_line2 }
        : {}),
      city: a?.city || '',
      state_province: a?.state_province || '',
      ...((this.customerAlias().trim() || this.addressForOrderOnly()) && a?.postal_code
        ? { postal_code: a.postal_code }
        : {}),
      country_code: a?.country_code || 'CO',
      ...coordinates,
      ...(a?.municipality_code?.trim()
        ? { municipality_code: a.municipality_code.trim() }
        : {}),
      recipient_name: this.customerDisplayName,
      recipient_phone: a?.phone_number || this.cartState()?.customer?.phone || '',
    };
  }

  /**
   * Contexto de envío ya capturado en el wizard, para las salidas que NO son
   * el cobro — hoy "Guardar borrador". Devuelve null mientras no haya método
   * elegido: sin método no hay envío que persistir, y el borrador debe
   * guardarse como orden normal en vez de inventar uno.
   */
  buildShippingContext(): (PosShippingSaleData & { shippingRateId: number | null }) | null {
    const method = this.selectedShippingMethod();
    if (!method) return null;
    return {
      shippingMethodId: method.id,
      shippingRateId: this.shippingRateId(),
      shippingCost: this.shippingCost(),
      ...this.manualPricePayload(),
      deliveryType: method.id === this.originalShipping()?.shippingMethodId
        ? this.originalShipping()!.deliveryType ?? this.resolveDeliveryType(method)
        : this.resolveDeliveryType(method),
      shippingAddress: this.buildShippingAddress(),
      customerAlias: this.customerAlias().trim() || undefined,
      deliveryNotes: this.notesControl.value || undefined,
      shippingAddressId: this.isPickupMethod() || this.customerAlias().trim() ||
        (this.addressForOrderOnly() && this.freeAddressEdited())
        ? undefined : (this.addressId() ?? undefined),
      // El borrador aplica `posShippingRateIdForPayload`; el editor lee
      // `shippingRateId` crudo (su backend ya rechaza costo manual vs tarifa).
      manualCostOverride: this.manualCostOverride(),
    };
  }

  /**
   * Para venta con alias, envía solo snapshot: el backend crea la fila huérfana
   * y la enlaza dentro de la transacción POS. Para cliente registrado se conserva
   * el antiguo best-effort del address book.
   *
   *  - Sin id guardado + dirección utilizable → CREATE via
   *    `CustomersService.createCustomerAddress` (incluye customer_id, lat/lng,
   *    postal_code) y usa el nuevo id.
   *  - Id guardado + payload distinto al guardado → UPDATE via
   *    `updateCustomerAddress`.
   *  - Id guardado sin cambios / dirección incompleta → procesa
   *    sin persistir.
   */
  private persistAddressThenProcess(
    a: AddressPayload | null,
    shippingAddress: PosShippingAddress,
    deliveryType: string,
    paymentRequest: PaymentRequest | null,
    creditConfig?: ShippingCreditConfig,
  ): void {
    const customer = this.cartState()?.customer;
    const customerId = Number(customer?.id);
    const alias = this.customerAlias().trim();
    if (alias) {
      this.processOrder(shippingAddress, deliveryType, paymentRequest, null, creditConfig);
      return;
    }
    const existingId = this.addressId();

    if (
      this.isPickupMethod() || !Number.isInteger(customerId) || customerId <= 0 ||
      !a?.address_line1 || !a?.city
    ) {
      this.processOrder(
        shippingAddress,
        deliveryType,
        paymentRequest,
        this.isPickupMethod() ? null : existingId,
        creditConfig,
      );
      return;
    }

    const dto = this.mapAddressToDto(a, customerId);

    // Caso 1: sin dirección guardada → CREAR y usar el nuevo id.
    if (!existingId) {
      const createDto: CustomerAddressPayload = { ...dto, is_primary: !customer?.addresses?.length };
      this.customersService
        .createCustomerAddress(createDto)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (created) => {
            const newId = Number(created?.id) || null;
            this.processOrder(shippingAddress, deliveryType, paymentRequest, newId, creditConfig);
          },
          error: (err) => {
            this.notifyAddressPersistFailed('No se pudo guardar la dirección');
            console.error('createCustomerAddress failed', err);
            this.processOrder(shippingAddress, deliveryType, paymentRequest, null, creditConfig);
          },
        });
      return;
    }

    // Caso 2: dirección guardada EDITADA → UPDATE antes de procesar.
    if (this.addressDiffersFromSaved(a, existingId)) {
      // Se movió la dirección (otro texto que ubica) y no quedó punto: el
      // UPDATE borra el de la libreta, que era de la dirección anterior. Sin
      // esto el PATCH ignora lat/lng ausentes y la próxima venta por
      // distancia con esta guardada cobraría la distancia vieja.
      const saved = this.cartState()?.customer?.addresses?.find((x) => x.id === existingId);
      const updateDto: CustomerAddressPayload = { ...dto };
      if (saved && !this.hasCoords(a) &&
        this.locationKey(a) !== this.locationKey(this.toAddressPayload(saved))) {
        updateDto.latitude = null;
        updateDto.longitude = null;
      }
      this.customersService
        .updateCustomerAddress(existingId, updateDto)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () =>
            this.processOrder(shippingAddress, deliveryType, paymentRequest, existingId, creditConfig),
          error: (err) => {
            this.notifyAddressPersistFailed('No se pudo actualizar la dirección');
            console.error('updateCustomerAddress failed', err);
            this.processOrder(shippingAddress, deliveryType, paymentRequest, existingId, creditConfig);
          },
        });
      return;
    }

    // Caso 3: sin cambios → procesa con el id existente.
    this.processOrder(shippingAddress, deliveryType, paymentRequest, existingId, creditConfig);
  }

  /** Registered-customer address book persistence remains best-effort. */
  private notifyAddressPersistFailed(title: string): void {
    this.toastService.show({
      variant: 'warning',
      title,
      description: 'La orden continúa con la dirección de esta venta.',
    });
  }

  private isValidManualShippingAmount(amount: number): boolean {
    if (!Number.isFinite(amount) || amount < 0) return false;
    const decimals = Math.min(2, Math.max(0, this.currencyService.currencyDecimals()));
    const scale = 10 ** decimals;
    return Math.abs(amount - Math.round(amount * scale) / scale) < 1e-8;
  }

  /**
   * Mapea `AddressPayload` (claves schema Prisma) al DTO del backend
   * (`address_line_1`, `state`, `country`), incluyendo GPS. Réplica del mapper
   * `customer-modal.mapAddressToDto` (mismo contrato `POST/PATCH /store/addresses`).
   */
  private mapAddressToDto(
    p: AddressPayload,
    customerId: number,
  ): CustomerAddressPayload {
    const dto: CustomerAddressPayload = {
      address_line_1: p.address_line1 ?? '',
      city: p.city ?? '',
      state: p.state_province ?? '',
      country: p.country_code ?? this.countryService.getDefaultCountry().code ?? 'CO',
      type: 'shipping',
      customer_id: customerId,
    };
    if (p.address_line2) dto.address_line_2 = p.address_line2;
    if (p.postal_code) dto.postal_code = p.postal_code;
    if (p.latitude != null) dto.latitude = String(p.latitude);
    if (p.longitude != null) dto.longitude = String(p.longitude);
    if (p.municipality_code) dto.municipality_code = p.municipality_code;
    const label = this.locationLabel().trim();
    if (label) dto.label = label;
    return dto;
  }

  /**
   * True cuando la dirección capturada difiere de la guardada del cliente
   * (comparación de campos textuales; lat/lng se omiten porque el seed inicial
   * llega sin coords y su ausencia no implica una edición del operador).
   */
  private addressDiffersFromSaved(a: AddressPayload, savedId: number): boolean {
    const saved = this.cartState()?.customer?.addresses?.find(
      (x) => x.id === savedId,
    );
    if (!saved) return false; // sin referencia para comparar → sin cambios
    const norm = (v: unknown) => (v == null ? '' : String(v).trim());
    return (
      norm(a.address_line1) !== norm(saved.address_line1) ||
      norm(a.city) !== norm(saved.city) ||
      norm(a.state_province) !== norm(saved.state_province) ||
      norm(a.postal_code) !== norm(saved.postal_code)
    );
  }

  private processOrder(
    shippingAddress: PosShippingAddress,
    deliveryType: string,
    paymentRequest: PaymentRequest | null,
    addressId: number | null,
    creditConfig?: ShippingCreditConfig,
  ): void {
    const savedOrderId = this.editingOrderId() ?? this.cartState()!.linkedOrderId;
    const sale$ = this.paymentService
      .processShippingSale(
        this.cartState()!,
        {
          shippingMethodId: this.selectedShippingMethod()!.id,
          shippingCost: this.shippingCost(),
          deliveryType,
          shippingAddress,
          customerAlias: this.customerAlias().trim() || undefined,
          deliveryNotes: this.notesControl.value || undefined,
          shippingAddressId: addressId,
          shippingRateId: this.shippingRateId(),
          ...this.manualPricePayload(),
          manualCostOverride: this.manualCostOverride(),
        },
        paymentRequest,
        'current_user',
        creditConfig,
        this.editingOrderId(),
      );
    // Una orden guardada queda cobrada aunque se salga antes de la respuesta.
    const charge$ = savedOrderId == null
      ? sale$
      : sale$.pipe(
          this.injector.get(SaleTicketAutoPrintService).recoverLostCharge(savedOrderId, { invoicesNow: true }),
          tap((response) => {
            if (!this.destroyRef.destroyed || !response.success) return;
            // Nadie abre la confirmación, que es la que imprime: el ticket sale desde aquí.
            const ticket = this.injector.get(SaleTicketAutoPrintService);
            void ticket.afterCharge(savedOrderId, { invoicesNow: true });
            if (response.order?.awaiting_transfer) ticket.trackTransfer(savedOrderId, response);
          }),
          finishInBackground(),
        );
    charge$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.isProcessing.set(false);
          if (response.success) {
            this.walletMultiAttemptKey = null;
            this.walletMultiAttemptSignature = null;
            this.shippingCompleted.emit({
              success: true,
              order: response.order,
              payment: response.payment,
              // QUI-576 — retención sufrida: explica Total vs lo cobrado.
              withholding: response.withholding,
              change: response.change,
              message: response.message,
              isShippingOrder: true,
              deliveryType,
            });
          } else {
            this.toastService.show({
              variant: 'error',
              title: 'Error',
              description: response.message || 'Error al procesar el envío',
            });
          }
        },
        error: (error) => {
          this.isProcessing.set(false);
          this.requoteRejectedShipping(error);
          this.toastService.show({
            variant: 'error',
            title: 'Error',
            description: error.message || 'Error al procesar el envío',
          });
        },
      });
  }
}
