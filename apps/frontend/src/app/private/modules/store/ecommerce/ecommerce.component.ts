import { Component, DestroyRef, computed, effect, signal, inject } from '@angular/core';

import {
  AbstractControl,
  FormBuilder,
  FormControl,
  FormGroup,
  FormsModule,
  ValidationErrors,
  Validators,
  ReactiveFormsModule,
} from '@angular/forms';
import {
  CdkDragDrop,
  DragDropModule,
  moveItemInArray,
} from '@angular/cdk/drag-drop';
import { startWith, firstValueFrom } from 'rxjs';
import { toSignal, takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { Store } from '@ngrx/store';
import {
  selectStoreSettings,
  selectUserStore,
} from '../../../../core/store/auth/auth.selectors';
import { ShippingMethodsService } from '../settings/shipping/services/shipping-methods.service';
import { EcommerceService } from './services/ecommerce.service';
import { ProductService } from '../products/services/product.service';
import { CategoriesService } from '../products/services/categories.service';
import {
  DEFAULT_CROSS_SELL_MAX_ITEMS,
  DEFAULT_CROSS_SELL_TITLE,
} from '../../../../shared/utils/checkout-cross-sell.util';
import { BrandsService } from '../products/services/brands.service';
import {
  EcommerceSettings,
  FooterSettings,
  SettingsResponse,
  SliderImage,
  SliderPhoto,
} from './interfaces';
import { crossSellProductOptions$ } from './utils/cross-sell-product-options.util';
import { catalogPayload } from './utils/quick-filters-payload.util';
import type { SliderActionType } from './interfaces';
import { FooterSettingsFormComponent } from './components/footer-settings-form';
import { StoreShareModalComponent } from './components/store-share-modal';
import {
  ToastService,
  DialogService,
  IconComponent,
  ButtonComponent,
  InputComponent,
  MultiSelectorComponent,
  SelectorComponent,
  SettingToggleComponent,
  StickyHeaderComponent,
  TextareaComponent,
  StickyHeaderActionButton,
  ImageSourceModalComponent,
} from '../../../../shared/components';
import { dataUrlToFile } from '../../../../shared/utils';
import { SelectorOption } from '../../../../shared/components/selector/selector.component';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { ProductState } from '../products/interfaces';
import { panelHour } from '../../../../shared/utils/panel-reading.util';
import { VENDIX_BRAND_COLORS } from '../../../../core/constants/vendix-brand-colors';

type HomeSectionKey =
  | 'slider'
  | 'welcome'
  | 'categories'
  | 'brands'
  | 'featured_products'
  | 'promotions'
  | 'menus';

interface HomeSectionAdminItem {
  key: HomeSectionKey;
  label: string;
  description: string;
  icon: string;
  defaultOrder: number;
  hasLimit: boolean;
  limitMax: number;
}

type SliderTargetField = 'product_id' | 'category_id' | 'brand_id';

const HOME_SECTION_ITEMS: HomeSectionAdminItem[] = [
  {
    key: 'slider',
    label: 'Slider principal',
    description: 'Hero visual, promociones y llamadas a la acción.',
    icon: 'image',
    defaultOrder: 10,
    hasLimit: false,
    limitMax: 1,
  },
  {
    key: 'welcome',
    label: 'Bienvenida',
    description: 'Título y párrafo independientes del slider.',
    icon: 'message-square',
    defaultOrder: 20,
    hasLimit: false,
    limitMax: 1,
  },
  {
    key: 'categories',
    label: 'Categorías',
    description: 'Accesos visuales a las familias de productos.',
    icon: 'layout-grid',
    defaultOrder: 30,
    hasLimit: true,
    limitMax: 24,
  },
  {
    key: 'brands',
    label: 'Marcas',
    description: 'Logos y accesos a marcas disponibles.',
    icon: 'tags',
    defaultOrder: 40,
    hasLimit: true,
    limitMax: 24,
  },
  {
    key: 'featured_products',
    label: 'Productos destacados',
    description: 'Colección curada con productos marcados como destacados.',
    icon: 'sparkles',
    defaultOrder: 50,
    hasLimit: true,
    limitMax: 48,
  },
  {
    key: 'promotions',
    label: 'Promociones activas',
    description:
      'Banner con las promociones automáticas vigentes de la tienda.',
    icon: 'ticket',
    defaultOrder: 60,
    hasLimit: false,
    limitMax: 1,
  },
  {
    key: 'menus',
    label: 'Cartas',
    description:
      'Cartas del restaurante con sus platos disponibles según el horario.',
    icon: 'book-open',
    // Subido 60 -> 70 para no empatar con `promotions` (default 60).
    defaultOrder: 70,
    hasLimit: false,
    limitMax: 1,
  },
];

/**
 * QUI-1138: «Máximo de productos» (1-12) solo se exige con el paso encendido.
 * Apagado, el campo se oculta y no debe bloquear el guardado.
 */
export function crossSellMaxItemsValidator(
  control: AbstractControl,
): ValidationErrors | null {
  if (control.parent?.get('enabled')?.value !== true) return null;
  return Validators.compose([
    Validators.required,
    Validators.min(1),
    Validators.max(12),
  ])!(control);
}

@Component({
  selector: 'app-ecommerce',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    FormsModule,
    DragDropModule,
    IconComponent,
    ButtonComponent,
    InputComponent,
    MultiSelectorComponent,
    SelectorComponent,
    SettingToggleComponent,
    StickyHeaderComponent,
    TextareaComponent,
    FooterSettingsFormComponent,
    StoreShareModalComponent,
    ImageSourceModalComponent,
  ],
  templateUrl: './ecommerce.component.html',
  styleUrls: ['./ecommerce.component.scss'],
})
export class EcommerceComponent {
  /**
   * Plantilla del pitch recomendado (texto de bienvenida para compartir; NO
   * va en el mensaje automático del pedido por WhatsApp). Al activar se
   * guarda ya resuelta (nombre + web reales).
   */
  readonly defaultWhatsappPitch =
    'Hola, bienvenido a {tienda} 🛍️✨ Aquí comprar es fácil, rápido y seguro: pide por nuestra web {web} y recíbelo donde estés 🚀';

  /** Nombre visible de la tienda (branding, misma fuente del storefront). */
  readonly pitchStoreName = computed(() => {
    const settings: any = this.store.selectSignal(selectStoreSettings)();
    return settings?.branding?.name || this.storeName || 'Mi Tienda';
  });

  /**
   * Web de la tienda para el pitch: el dominio del QR de tienda
   * (fallback: URL del ecommerce).
   */
  readonly pitchWebUrl = computed(
    () => this.ecommerceQrTargetUrl() || this.ecommerceUrl() || '',
  );

  /** Pitch por defecto con {tienda} y {web} ya resueltos. */
  readonly resolvedDefaultPitch = computed(() =>
    this.resolvePitchVars(this.defaultWhatsappPitch),
  );

  /** Resuelve {tienda}/{web} con los valores reales de la tienda. */
  private resolvePitchVars(template: string): string {
    return (template || '')
      .replaceAll('{tienda}', this.pitchStoreName())
      .replaceAll('{web}', this.pitchWebUrl());
  }

  /** Copia el pitch actual (ya resuelto) al portapapeles. */
  copyWhatsappPitch(): void {
    const text = this.resolvePitchVars(
      this.whatsappPitchControl?.value || this.defaultWhatsappPitch,
    );
    if (!text) return;

    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(text)
        .then(() => this.toastService.success('Pitch copiado'))
        .catch(() => this.copyWhatsappPitchFallback(text));
      return;
    }

    this.copyWhatsappPitchFallback(text);
  }

  private copyWhatsappPitchFallback(text: string): void {
    if (typeof document === 'undefined') {
      this.toastService.error('No se pudo copiar el pitch');
      return;
    }

    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();

    try {
      document.execCommand('copy');
      this.toastService.success('Pitch copiado');
    } catch {
      this.toastService.error('No se pudo copiar el pitch');
    }

    document.body.removeChild(textarea);
  }

  private fb = inject(FormBuilder);
  private ecommerceService = inject(EcommerceService);
  private productService = inject(ProductService);
  private categoriesService = inject(CategoriesService);
  private brandsService = inject(BrandsService);
  private toastService = inject(ToastService);
  private dialogService = inject(DialogService);
  private currencyService = inject(CurrencyFormatService);
  private store = inject(Store);
  private router = inject(Router);
  private shippingMethodsService = inject(ShippingMethodsService);
  private destroyRef = inject(DestroyRef);

  // Currencies for selector
  // Mode detection
  isSetupMode = signal(false);
  isEditMode = signal(false);

  // Form & UI state
  settingsForm: FormGroup = this.createForm();
  readonly isLoading = signal(false);
  isSaving = signal(false);
  /** Valor guardado de `catalog.enable_quick_filters`; ver `catalogPayload`. */
  private savedQuickFilters = false;
  hasShippingMethods = signal<boolean | null>(null);

  private readonly formValueSignal = toSignal(
    this.settingsForm.valueChanges.pipe(
      startWith(this.settingsForm.getRawValue()),
    ),
    { initialValue: this.settingsForm.getRawValue() },
  );

  /**
   * Disponibilidad pública de la tienda como signal (zoneless-safe): se deriva
   * del valueChanges del control `general.store_available` con startWith para
   * lectura síncrona en plantilla. No leer `.value` directamente en el template.
   */
  readonly storeAvailable = toSignal(
    this.storeAvailableControl.valueChanges.pipe(
      startWith(this.storeAvailableControl.value),
    ),
    { initialValue: this.storeAvailableControl.value },
  );

  /** La sección "Cartas" solo aplica a tiendas de industria restaurant. */
  readonly isRestaurant = computed<boolean>(() => {
    const settings: any = this.store.selectSignal(selectStoreSettings)();
    const industries: string[] = settings?.general?.industries ?? [];
    return Array.isArray(industries) && industries.includes('restaurant');
  });

  readonly orderedHomeSections = computed<HomeSectionAdminItem[]>(() => {
    const sections = this.formValueSignal()?.home_sections ?? {};
    const isRestaurant = this.isRestaurant();
    return HOME_SECTION_ITEMS.filter(
      (section) => section.key !== 'menus' || isRestaurant,
    )
      .map((section) => ({
        ...section,
        defaultOrder: Number(
          sections?.[section.key]?.sort_order ?? section.defaultOrder,
        ),
      }))
      .sort((a, b) => a.defaultOrder - b.defaultOrder);
  });

  readonly primaryColor = computed(
    () => this.formValueSignal()?.inicio?.colores?.primary_color ?? VENDIX_BRAND_COLORS.primary,
  );
  readonly secondaryColor = computed(
    () => this.formValueSignal()?.inicio?.colores?.secondary_color ?? VENDIX_BRAND_COLORS.secondary,
  );
  readonly accentColor = computed(
    () => this.formValueSignal()?.inicio?.colores?.accent_color ?? VENDIX_BRAND_COLORS.accent,
  );

  // ─── Preferencias de zona bloqueadas a Colombia ───────────────────────────
  // Solo se ofrece la opción colombiana (COP / es-CO / America/Bogota) como
  // valor por defecto; si la tienda ya tiene otro valor guardado en BD se
  // conserva como opción adicional para no romper el selector ni perder datos.
  // Se exponen como `computed` (referencia memoizada) para evitar
  // ExpressionChangedAfterItHasBeenCheckedError en zoneless.
  private readonly CO_CURRENCY: SelectorOption = {
    value: 'COP',
    label: 'Peso Colombiano (COP)',
  };
  private readonly CO_LOCALE: SelectorOption = {
    value: 'es-CO',
    label: 'Español (Colombia)',
  };
  private readonly CO_TIMEZONE: SelectorOption = {
    value: 'America/Bogota',
    label: 'Bogotá (UTC-5)',
  };

  readonly currencyOptions = computed<SelectorOption[]>(() =>
    this.lockedZoneOptions(
      this.formValueSignal()?.general?.currency,
      this.CO_CURRENCY,
    ),
  );
  readonly localeOptions = computed<SelectorOption[]>(() =>
    this.lockedZoneOptions(
      this.formValueSignal()?.general?.locale,
      this.CO_LOCALE,
    ),
  );
  readonly timezoneOptions = computed<SelectorOption[]>(() =>
    this.lockedZoneOptions(
      this.formValueSignal()?.general?.timezone,
      this.CO_TIMEZONE,
    ),
  );

  /** [opción CO] + el valor actual si difiere (preserva datos históricos de BD). */
  private lockedZoneOptions(
    current: string | null | undefined,
    co: SelectorOption,
  ): SelectorOption[] {
    return current && current !== co.value
      ? [co, { value: current, label: current }]
      : [co];
  }

  // Slider images
  readonly sliderImages = signal<SliderImage[]>([]);
  readonly activeImageIndex = signal(0);
  readonly isUploadingImage = computed(() =>
    this.sliderImages().some((image) => image.uploading),
  );
  readonly sliderProductOptions = signal<SelectorOption[]>([]);
  readonly sliderCategoryOptions = signal<SelectorOption[]>([]);
  readonly sliderBrandOptions = signal<SelectorOption[]>([]);
  /**
   * QUI-1138: productos para «¿Se te olvidó algo?». Lista propia y más amplia
   * que la del slider (100), más los ya guardados que queden fuera del corte,
   * para que el comercio vea y conserve lo que eligió.
   */
  readonly crossSellProductOptions = signal<SelectorOption[]>([]);
  /** QUI-1310: opciones del logo del slider. */
  readonly sliderLogoShapeOptions: SelectorOption[] = [
    { value: 'circle', label: 'Circular' },
    { value: 'rounded', label: 'Semicuadrada' },
  ];
  readonly sliderLogoPositionOptions: SelectorOption[] = [
    { value: 'left', label: 'Izquierda' },
    { value: 'right', label: 'Derecha' },
  ];
  /** Zoneless: se lee del valor del formulario como señal, no de `.value`. */
  readonly sliderProfileLogoEnabled = computed(
    () => this.formValueSignal()?.slider?.profile_logo?.enabled === true,
  );
  /** Tienda de la sesión (su `logo_url` es el logo propio de la tienda). */
  private readonly userStore = this.store.selectSignal(selectUserStore);
  /**
   * QUI-1310: hay un logo que el slider puede mostrar: el de Inicio o el
   * logo propio de la tienda (la tienda en línea usa los dos, nunca el de
   * Vendix). Sin ninguno, el panel avisa que hay que subirlo.
   */
  readonly hasStoreLogo = computed(
    (): boolean => !!this.logoPreview() || !!this.userStore()?.logo_url,
  );

  readonly sliderActionOptions: Array<{
    value: SliderActionType;
    label: string;
  }> = [
    { value: 'none', label: 'Sin acción' },
    { value: 'internal_url', label: 'URL interna' },
    { value: 'external_url', label: 'URL externa' },
    { value: 'product', label: 'Producto' },
    { value: 'category', label: 'Categoría' },
    { value: 'brand', label: 'Marca' },
  ];
  readonly activeSliderTargetField = computed<SliderTargetField | null>(() => {
    const active = this.sliderImages()[this.activeImageIndex()];
    if (!active) return null;
    if (active.action_type === 'product') return 'product_id';
    if (active.action_type === 'category') return 'category_id';
    if (active.action_type === 'brand') return 'brand_id';
    return null;
  });
  readonly activeSliderTargetOptions = computed<SelectorOption[]>(() => {
    const field = this.activeSliderTargetField();
    if (field === 'product_id') {
      return this.sliderProductOptions();
    }
    if (field === 'category_id') {
      return this.sliderCategoryOptions();
    }
    if (field === 'brand_id') {
      return this.sliderBrandOptions();
    }
    return [];
  });
  readonly activeSliderTargetValues = computed<(string | number)[]>(() => {
    const active = this.sliderImages()[this.activeImageIndex()];
    const field = this.activeSliderTargetField();
    if (!active || !field || !active[field]) return [];
    return [active[field] as number];
  });
  readonly activeSliderTargetLabel = computed(() => {
    const field = this.activeSliderTargetField();
    if (field === 'product_id') return 'Producto destino';
    if (field === 'category_id') return 'Categoría destino';
    if (field === 'brand_id') return 'Marca destino';
    return 'Destino';
  });

  // Logo state
  readonly isUploadingLogo = signal(false);
  readonly logoPreview = signal<string | null>(null);
  /** El que no se pudo subir, para reintentar sin volver a elegirlo. */
  readonly failedLogo = signal<string | null>(null);
  logoKey: string | null = null;
  readonly isUploadingFavicon = signal(false);
  readonly faviconPreview = signal<string | null>(null);
  /** El que no se pudo subir, para reintentar sin volver a elegirlo. */
  readonly failedFavicon = signal<string | null>(null);
  faviconKey: string | null = null;
  /** Una foto que ya se ve pero aún sube: guardar ahora la dejaría por fuera. */
  readonly isUploadingAnyImage = computed(
    () => this.isUploadingImage() || this.isUploadingLogo() || this.isUploadingFavicon(),
  );

  // Image source modal state (slider multi / logo single / favicon single)
  readonly MAX_SLIDER_IMAGES = 5;
  readonly sliderModalOpen = signal(false);
  readonly logoModalOpen = signal(false);
  readonly faviconModalOpen = signal(false);
  readonly sliderRemainingSlots = computed(() =>
    Math.max(0, this.MAX_SLIDER_IMAGES - this.sliderImages().length),
  );

  // Store info for auto-fill
  storeName = 'Mi Tienda';

  // Ecommerce URL for "Open Store" button
  readonly ecommerceUrl = signal<string | null>(null);
  readonly ecommerceQrCodeDataUrl = signal<string | null>(null);
  readonly ecommerceQrTargetUrl = signal<string | null>(null);
  readonly ecommerceQrGeneratedAt = signal<string | null>(null);
  readonly ecommerceQrStale = signal(false);
  readonly isGeneratingQr = signal(false);

  // Share modal state
  readonly isShareModalOpen = signal(false);

  // Footer settings (managed separately from the main form)
  readonly footerSettings = signal<FooterSettings | undefined>(undefined);

  readonly ecommerceHeaderActions = computed<StickyHeaderActionButton[]>(() => {
    this.formValueSignal();
    // Footer is a child form whose valueChanges do NOT bubble into settingsForm,
    // so settingsForm.valueChanges won't fire when the user edits redes sociales.
    // Reading the footerSettings signal here makes the computed re-evaluate when
    // onFooterChange() calls footerSettings.set(...), which is what flips
    // settingsForm.pristine → false via the subsequent markAsDirty().
    this.footerSettings();
    const actions: StickyHeaderActionButton[] = [];
    const isPristine = this.settingsForm.pristine;
    const isInvalid = this.settingsForm.invalid;
    const isSaving = this.isSaving();
    const isUploading = this.isUploadingAnyImage();

    if (this.isSetupMode()) {
      actions.push({
        id: 'reset',
        label: 'Restablecer',
        variant: 'outline',
        disabled: isSaving || isPristine,
      });
    }

    const ecommerceUrl = this.ecommerceUrl();

    if (this.isEditMode() && ecommerceUrl) {
      actions.push({
        id: 'share',
        label: 'Compartir',
        variant: 'outline',
        icon: 'share-2',
        disabled: !ecommerceUrl,
      });
      actions.push({
        id: 'open',
        label: 'Abrir Tienda',
        variant: 'outline',
        icon: 'external-link',
        disabled: !ecommerceUrl,
      });
    }

    actions.push({
      id: 'save',
      label: isSaving
        ? 'Guardando...'
        : isUploading
          ? 'Subiendo imagen...'
          : this.isSetupMode()
            ? 'Configurar Tienda'
            : 'Guardar Cambios',
      variant: 'primary',
      icon: isSaving || isUploading ? undefined : 'save',
      loading: isSaving || isUploading,
      disabled: isSaving || isUploading || isPristine || isInvalid,
    });

    return actions;
  });

  constructor() {
    this.setupWhatsappPrefixEnforcement();
    this.loadSettings();
    this.loadSliderTargetOptions();
    this.currencyService.loadCurrency();
    this.checkShippingStatus();
    this.landOnLinkedBlock(inject(ActivatedRoute).snapshot.fragment);

    this.destroyRef.onDestroy(() => {});
  }

  /**
   * A link to a block (`/admin/ecommerce#section-cart`) lands on it, once: saving
   * reloads the form and must not move the screen. The form renders after the
   * loading state leaves, hence the timer.
   */
  private landOnLinkedBlock(fragment: string | null): void {
    let pending = !!fragment;
    effect(() => {
      if (this.isLoading() || !pending) return;
      pending = false;
      setTimeout(() => document.getElementById(fragment!)?.scrollIntoView({ block: 'start' }));
    });
  }

  /**
   * Create the settings form with nested structure
   */
  private createForm(): FormGroup {
    return this.fb.group({
      // App type identifier (always STORE_ECOMMERCE)
      app: ['STORE_ECOMMERCE'],

      // Sección Inicio
      inicio: this.fb.group({
        titulo: [''],
        parrafo: [''],
        logo_url: [''],
        favicon_url: [''],
        colores: this.fb.group({
          primary_color: [VENDIX_BRAND_COLORS.primary],
          secondary_color: [VENDIX_BRAND_COLORS.secondary],
          accent_color: [VENDIX_BRAND_COLORS.accent],
        }),
      }),

      // Configuración General
      general: this.fb.group({
        currency: ['COP'],
        locale: ['es-CO'],
        timezone: ['America/Bogota'],
        // Disponibilidad pública de la tienda (persiste de forma inmediata,
        // independiente del botón Guardar). Default true.
        store_available: [true],
        unavailable_message: [''],
      }),

      // Slider Principal
      slider: this.fb.group({
        enable: [false],
        photos: this.fb.array([]),
        // QUI-1310: logo de la tienda como foto de perfil del slider.
        // Apagado por defecto; circular y a la izquierda si se activa.
        profile_logo: this.fb.group({
          enabled: [false],
          shape: ['circle'],
          position: ['left'],
        }),
      }),

      // Secciones del inicio
      home_sections: this.fb.group({
        slider: this.fb.group({
          enabled: [true],
          title: ['Slider principal'],
          subtitle: ['La primera historia visual de tu tienda'],
          sort_order: [10, [Validators.min(1)]],
        }),
        welcome: this.fb.group({
          enabled: [false],
          title: [''],
          subtitle: [''],
          sort_order: [20, [Validators.min(1)]],
        }),
        categories: this.fb.group({
          enabled: [true],
          title: ['Categorías'],
          subtitle: ['Explora por tipo de producto'],
          limit: [8, [Validators.min(1), Validators.max(24)]],
          sort_order: [30, [Validators.min(1)]],
        }),
        brands: this.fb.group({
          enabled: [true],
          title: ['Marcas'],
          subtitle: ['Compra por tus marcas favoritas'],
          limit: [8, [Validators.min(1), Validators.max(24)]],
          sort_order: [40, [Validators.min(1)]],
        }),
        featured_products: this.fb.group({
          enabled: [true],
          title: ['Productos destacados'],
          subtitle: ['Selección especial de la tienda'],
          limit: [16, [Validators.min(1), Validators.max(48)]],
          sort_order: [50, [Validators.min(1)]],
        }),
        promotions: this.fb.group({
          enabled: [false],
          title: ['Promociones activas'],
          subtitle: ['Aprovecha las ofertas vigentes de la tienda'],
          sort_order: [60, [Validators.min(1)]],
        }),
        menus: this.fb.group({
          enabled: [false],
          title: ['Nuestras cartas'],
          subtitle: ['Descubre los platos disponibles según el horario'],
          // hide = solo platos disponibles ahora; badge = mostrar todos con
          // "Disponible a las HH:mm" en los que están fuera de horario.
          availability_display: ['hide'],
          // Subido 60 -> 70 para no empatar con `promotions` (default 60).
          sort_order: [70, [Validators.min(1)]],
        }),
      }),

      // Catálogo
      catalog: this.fb.group({
        products_per_page: [16],
        show_out_of_stock: [false],
        allow_reviews: [true],
        show_variants: [true],
        show_related_products: [false],
        enable_filters: [false],
        // Opt-in: apagado por defecto (capacidad nueva de multi-tarifa).
        enable_sale_unit_selector: [false],
        // Opt-in: apagado por defecto (indicador ~X min en vitrina).
        show_preparation_time: [false],
        // QUI-1292: filtros rápidos bajo el navbar. Apagado por defecto.
        enable_quick_filters: [false],
      }),

      // Carrito
      cart: this.fb.group({
        cart_expiration_hours: [24],
        max_quantity_per_item: [10],
      }),

      // Checkout
      checkout: this.fb.group({
        whatsapp_checkout: [false],
        whatsapp_number: ['', [Validators.pattern(/^\+57[\d+#*\s()-]*$/)]],
        confirm_whatsapp_number: [
          '',
          [Validators.pattern(/^\+57[\d+#*\s()-]*$/)],
        ], // frontend-only, never sent to backend
        whatsapp_pitch: ['', [Validators.maxLength(500)]],
        require_registration: [false],
        allow_guest_booking: [false],
        require_payment_receipt: [false],
        // QUI-1227: impuestos en el detalle del carrito. Oculto por defecto.
        show_tax_breakdown: [false],
        // QUI-1138: «¿Se te olvidó algo?» antes de pagar. Apagado por defecto.
        cross_sell: this.fb.group({
          enabled: [false],
          title: [DEFAULT_CROSS_SELL_TITLE, [Validators.maxLength(80)]],
          product_ids: [[] as number[]],
          category_ids: [[] as number[]],
          // Solo se valida con el paso encendido: apagado, un valor vacío
          // oculto no debe bloquear el guardado del resto de ajustes.
          max_items: [
            DEFAULT_CROSS_SELL_MAX_ITEMS,
            [crossSellMaxItemsValidator],
          ],
        }),
      }),

      // Pedidos (vista pública /pedido/:token) — opt-out: apagar = visible.
      orders: this.fb.group({
        hide_tracking_progress: [false],
        hide_prep_eta: [false],
      }),
    });
  }

  // --- Typed Getters for Form Controls ---
  get inicioGroup(): FormGroup {
    return this.settingsForm.get('inicio') as FormGroup;
  }
  get catalogGroup(): FormGroup {
    return this.settingsForm.get('catalog') as FormGroup;
  }
  get cartGroup(): FormGroup {
    return this.settingsForm.get('cart') as FormGroup;
  }
  get checkoutGroup(): FormGroup {
    return this.settingsForm.get('checkout') as FormGroup;
  }
  get generalGroup(): FormGroup {
    return this.settingsForm.get('general') as FormGroup;
  }

  // Inicio
  get primaryColorControl() {
    return this.inicioGroup.get('colores.primary_color') as any;
  }
  get secondaryColorControl() {
    return this.inicioGroup.get('colores.secondary_color') as any;
  }
  get accentColorControl() {
    return this.inicioGroup.get('colores.accent_color') as any;
  }

  // General
  get currencyControl() {
    return this.generalGroup.get('currency') as any;
  }
  get localeControl() {
    return this.generalGroup.get('locale') as any;
  }
  get timezoneControl() {
    return this.generalGroup.get('timezone') as any;
  }
  get storeAvailableControl(): FormControl<boolean> {
    return this.generalGroup.get('store_available') as FormControl<boolean>;
  }
  get unavailableMessageControl(): FormControl<string> {
    return this.generalGroup.get('unavailable_message') as FormControl<string>;
  }

  // Slider
  get sliderEnableControl() {
    return this.settingsForm.get('slider.enable') as any;
  }

  // Catalog
  get productsPerPageControl() {
    return this.catalogGroup.get('products_per_page') as any;
  }
  get showOutOfStockControl() {
    return this.catalogGroup.get('show_out_of_stock') as any;
  }
  get allowReviewsControl() {
    return this.catalogGroup.get('allow_reviews') as any;
  }
  get showVariantsControl() {
    return this.catalogGroup.get('show_variants') as any;
  }
  get showRelatedProductsControl() {
    return this.catalogGroup.get('show_related_products') as any;
  }
  get enableFiltersControl() {
    return this.catalogGroup.get('enable_filters') as any;
  }
  get enableSaleUnitSelectorControl() {
    return this.catalogGroup.get('enable_sale_unit_selector') as any;
  }
  get showPreparationTimeControl() {
    return this.catalogGroup.get('show_preparation_time') as any;
  }
  get enableQuickFiltersControl(): FormControl<boolean> {
    return this.catalogGroup.get('enable_quick_filters') as FormControl<boolean>;
  }

  // Cart
  get cartExpirationHoursControl() {
    return this.cartGroup.get('cart_expiration_hours') as any;
  }
  get maxQuantityPerItemControl() {
    return this.cartGroup.get('max_quantity_per_item') as any;
  }

  // Checkout
  get whatsappCheckoutControl() {
    return this.checkoutGroup.get('whatsapp_checkout') as any;
  }
  get whatsappNumberControl() {
    return this.checkoutGroup.get('whatsapp_number') as any;
  }
  get confirmWhatsappNumberControl() {
    return this.checkoutGroup.get('confirm_whatsapp_number') as any;
  }
  get whatsappPitchControl() {
    return this.checkoutGroup.get('whatsapp_pitch') as any;
  }
  get requireRegistrationControl() {
    return this.checkoutGroup.get('require_registration') as any;
  }
  get allowGuestBookingControl() {
    return this.checkoutGroup.get('allow_guest_booking') as any;
  }
  get requirePaymentReceiptControl() {
    return this.checkoutGroup.get('require_payment_receipt') as any;
  }
  get showTaxBreakdownControl(): FormControl<boolean> {
    return this.checkoutGroup.get('show_tax_breakdown') as FormControl<boolean>;
  }
  get crossSellGroup(): FormGroup {
    return this.checkoutGroup.get('cross_sell') as FormGroup;
  }
  get crossSellEnabledControl(): FormControl<boolean> {
    return this.crossSellGroup.get('enabled') as FormControl<boolean>;
  }
  get crossSellTitleControl(): FormControl<string> {
    return this.crossSellGroup.get('title') as FormControl<string>;
  }
  get crossSellProductIdsControl(): FormControl<number[]> {
    return this.crossSellGroup.get('product_ids') as FormControl<number[]>;
  }
  get crossSellCategoryIdsControl(): FormControl<number[]> {
    return this.crossSellGroup.get('category_ids') as FormControl<number[]>;
  }
  get crossSellMaxItemsControl(): FormControl<number> {
    return this.crossSellGroup.get('max_items') as FormControl<number>;
  }
  get ordersGroup(): FormGroup {
    return this.settingsForm.get('orders') as FormGroup;
  }

  // Pedidos (vista pública /pedido/:token)
  get hideTrackingProgressControl() {
    return this.ordersGroup.get('hide_tracking_progress') as any;
  }
  get hidePrepEtaControl() {
    return this.ordersGroup.get('hide_prep_eta') as any;
  }

  /**
   * Enforces that WhatsApp number inputs always start with +57
   */
  private setupWhatsappPrefixEnforcement(): void {
    const controls = [
      this.whatsappNumberControl,
      this.confirmWhatsappNumberControl,
    ];

    controls.forEach((control) => {
      control.valueChanges
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe((value: string) => {
          if (!value || value.length < 3) {
            control.setValue('+57', { emitEvent: false });
            return;
          }

          if (!value.startsWith('+57')) {
            // Keep content but ensure prefix
            let cleanValue = value.replace(/^\+?5?7?/, '');
            control.setValue('+57' + cleanValue, { emitEvent: false });
          }
        });
    });

    // QUI-1138: al encender/apagar el paso se revalida «Máximo de productos».
    this.crossSellEnabledControl.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.crossSellMaxItemsControl.updateValueAndValidity());

    // Handle the toggle: when enabled, initialize with +57 if empty
    this.whatsappCheckoutControl.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((enabled: boolean) => {
        if (enabled) {
          if (!this.whatsappNumberControl.value) {
            this.whatsappNumberControl.setValue('+57', { emitEvent: false });
          }
          if (!this.confirmWhatsappNumberControl.value) {
            this.confirmWhatsappNumberControl.setValue('+57', {
              emitEvent: false,
            });
          }
          // Prefill the recommended pitch on first activation, already
          // resolved with the real store name + web so the store sees
          // (and can tweak) the final text. Sin dominio aún, {web} queda
          // como plantilla y se resuelve al enviar.
          if (!this.whatsappPitchControl.value) {
            const prefill = this.pitchWebUrl()
              ? this.resolvedDefaultPitch()
              : this.defaultWhatsappPitch.replaceAll(
                  '{tienda}',
                  this.pitchStoreName(),
                );
            this.whatsappPitchControl.setValue(prefill, {
              emitEvent: false,
            });
          }
        }
      });
  }

  /**
   * Load settings and determine mode (setup vs edit)
   */
  private loadSettings(): void {
    this.isLoading.set(true);
    this.ecommerceService
      .getSettings()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: SettingsResponse) => {
          this.loadCrossSellProductOptions(
            response.config?.checkout?.cross_sell?.product_ids ?? [],
          );
          if (response.exists && response.config) {
            // MODO EDICIÓN: configuración existe
            this.isEditMode.set(true);
            this.isSetupMode.set(false);
            this.settingsForm.patchValue(response.config);
            this.savedQuickFilters =
              response.config.catalog?.enable_quick_filters === true;
            this.hydrateWelcomeSection(response.config);

            // Pre-fill confirm_whatsapp_number from saved number
            if (response.config.checkout?.whatsapp_number) {
              let num = response.config.checkout.whatsapp_number;
              if (!num.startsWith('+57'))
                num = '+57' + num.replace(/^\+?5?7?/, '');
              this.whatsappNumberControl.setValue(num, { emitEvent: false });
              this.confirmWhatsappNumberControl.setValue(num, {
                emitEvent: false,
              });
            }

            // Cargar logo si existe
            if (response.config.inicio?.logo_url) {
              this.logoPreview.set(response.config.inicio.logo_url);
              this.logoKey = response.config.inicio.logo_url;
            } else {
              this.logoPreview.set(null);
              this.logoKey = null;
            }
            const faviconUrl =
              response.config.inicio?.favicon_url ||
              response.branding?.favicon_url ||
              this.getStoreBrandingFaviconUrl();
            // El ícono del panel solo se muestra: guardarlo lo volvería propio.
            this.faviconPreview.set(faviconUrl || null);
            this.faviconKey = response.config.inicio?.favicon_url || null;

            // Cargar imágenes del slider
            if (response.config.slider?.photos) {
              this.sliderImages.set(
                response.config.slider.photos
                  .filter((photo) => !!(photo.url || photo.key))
                  .map((photo) => ({
                    url: photo.url || undefined,
                    key: photo.key || undefined,
                    title: photo.title,
                    caption: photo.caption,
                    action_type: photo.action_type || 'none',
                    action_label: photo.action_label,
                    action_url: photo.action_url,
                    product_id: photo.product_id ?? null,
                    category_id: photo.category_id ?? null,
                    brand_id: photo.brand_id ?? null,
                    open_in_new_tab: photo.open_in_new_tab ?? true,
                  })),
              );
            } else {
              this.sliderImages.set([]);
            }

            // Cargar configuración del footer
            this.footerSettings.set(response.config.footer);

            // Obtener la URL de la Ecommerce desde la respuesta del endpoint
            this.ecommerceUrl.set(response.ecommerceUrl || null);
            this.ecommerceQrCodeDataUrl.set(response.qrCodeDataUrl || null);
            this.ecommerceQrTargetUrl.set(
              response.qrCodeUrl || response.ecommerceUrl || null,
            );

            // Migrar pitch guardado con tokens ({tienda}/{web}) al texto
            // final con los valores reales: el token nunca debe verse.
            const savedPitch = this.whatsappPitchControl?.value as
              | string
              | null;
            if (
              savedPitch &&
              (savedPitch.includes('{tienda}') ||
                savedPitch.includes('{web}'))
            ) {
              const migrated = this.resolvePitchVars(savedPitch);
              if (migrated !== savedPitch) {
                this.whatsappPitchControl.setValue(migrated, {
                  emitEvent: false,
                });
              }
            }
            this.ecommerceQrGeneratedAt.set(response.qrCodeGeneratedAt || null);
            this.ecommerceQrStale.set(!!response.qrCodeStale);
          } else {
            // MODO SETUP: no existe configuración
            this.isSetupMode.set(true);
            this.isEditMode.set(false);
            this.ecommerceUrl.set(null);
            this.ecommerceQrCodeDataUrl.set(null);
            this.ecommerceQrTargetUrl.set(null);
            this.ecommerceQrGeneratedAt.set(null);
            this.ecommerceQrStale.set(false);
            this.loadTemplate();
          }
          this.isLoading.set(false);
        },
        error: (error) => {
          this.toastService.error(
            'Error al cargar configuración: ' + error.message,
          );
          this.isLoading.set(false);
        },
      });
  }

  /**
   * Load default template (used in setup mode)
   */
  private loadTemplate(): void {
    this.isLoading.set(true);
    this.ecommerceService
      .getTemplate('basic')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (template: EcommerceSettings) => {
          this.settingsForm.patchValue(template);
          this.hydrateWelcomeSection(template);
          this.logoPreview.set(template.inicio?.logo_url || null);
          this.logoKey = template.inicio?.logo_url || null;
          const faviconUrl =
            template.inicio?.favicon_url || this.getStoreBrandingFaviconUrl();
          this.faviconPreview.set(faviconUrl);
          this.faviconKey = template.inicio?.favicon_url || null;
          this.sliderImages.set([]);
          this.activeImageIndex.set(0);
          // Cargar defaults del footer
          this.footerSettings.set(template.footer);
          this.isLoading.set(false);
        },
        error: (error) => {
          this.toastService.error('Error al cargar template: ' + error.message);
          this.isLoading.set(false);
        },
      });
  }

  /** QUI-1138: hasta 500 productos activos + los guardados fuera de ese corte. */
  private loadCrossSellProductOptions(savedIds: number[] = []): void {
    crossSellProductOptions$(this.productService, savedIds)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((options) => this.crossSellProductOptions.set(options));
  }

  private loadSliderTargetOptions(): void {
    this.productService
      .getProducts({ page: 1, limit: 100, state: ProductState.ACTIVE })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.sliderProductOptions.set(
            (response.data || []).map((product) => ({
              value: product.id,
              label: product.name,
              description: product.sku || undefined,
            })),
          );
        },
        error: () => this.sliderProductOptions.set([]),
      });

    this.categoriesService
      .getAllCategories()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (categories) => {
          this.sliderCategoryOptions.set(
            categories.map((category) => ({
              value: category.id,
              label: category.name,
            })),
          );
        },
        error: () => this.sliderCategoryOptions.set([]),
      });

    this.brandsService
      .getAllBrands()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (brands) => {
          this.sliderBrandOptions.set(
            brands.map((brand) => ({
              value: brand.id,
              label: brand.name,
            })),
          );
        },
        error: () => this.sliderBrandOptions.set([]),
      });
  }

  /**
   * Check if the store has active shipping methods configured
   */
  private checkShippingStatus(): void {
    this.shippingMethodsService
      .getShippingMethodStats()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (stats) => this.hasShippingMethods.set(stats.enabled_methods > 0),
        error: () => this.hasShippingMethods.set(false),
      });
  }

  navigateToShipping(): void {
    this.router.navigate(['/admin/settings/shipping']);
  }

  private async showShippingRedirectModal(): Promise<void> {
    const confirmed = await this.dialogService.confirm({
      title: 'Configurar Métodos de Envío',
      message:
        'Tu tienda necesita al menos un método de envío activo para que los clientes puedan completar sus compras. Te redirigiremos a la configuración de envíos.',
      confirmText: 'Ir a Configuración de Envíos',
      cancelText: 'Configurar después',
    });
    if (confirmed) {
      this.router.navigate(['/admin/settings/shipping']);
    }
  }

  /**
   * Open the shared image-source modal to add slider images (multi).
   */
  openSliderModal(): void {
    if (this.isUploadingImage() || this.waitForSave()) return;
    if (this.sliderRemainingSlots() <= 0) {
      this.toastService.warning(
        `Máximo ${this.MAX_SLIDER_IMAGES} imágenes permitidas`,
      );
      return;
    }
    this.sliderModalOpen.set(true);
  }

  /**
   * Handle cropped slider data URLs emitted by the shared modal.
   * Each data URL is converted to a File and uploaded via uploadSliderImage,
   * persisting the returned S3 key into the slider photos array.
   */
  onSliderImagesAdded(dataUrls: string[]): void {
    if (this.waitForSave()) return;
    const available_slots = this.sliderRemainingSlots();
    if (available_slots <= 0) {
      this.toastService.warning(
        `Máximo ${this.MAX_SLIDER_IMAGES} imágenes permitidas`,
      );
      return;
    }

    const added: SliderImage[] = dataUrls
      .slice(0, available_slots)
      .map((url, idx) => ({ url, upload_id: `${Date.now()}-${idx}` }));
    // Se ven al instante; mientras tanto se suben.
    this.sliderImages.update((arr) => [...arr, ...added]);
    added.forEach((image) => this.uploadSliderPhoto(image));
  }

  /**
   * Una foto que entra mientras se guarda no viajaría en ese guardado y el botón
   * quedaría apagado con ella pendiente.
   */
  private waitForSave(): boolean {
    if (!this.isSaving()) return false;
    this.toastService.info('Espera a que termine de guardar y elige la foto de nuevo');
    return true;
  }

  /** Sube (o reintenta) una foto del slider que ya se ve en pantalla. */
  uploadSliderPhoto(image: SliderImage): void {
    const { upload_id, url } = image;
    if (!upload_id || !url || this.waitForSave()) return;
    this.replaceSliderPhoto(upload_id, { url, upload_id, uploading: true });

    this.ecommerceService
      .uploadSliderImage(dataUrlToFile(url, `slider-${upload_id}.jpg`))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.replaceSliderPhoto(upload_id, {
            url: result.url || result.key,
            key: result.key,
            thumbnail: result.thumbKey,
            title: '',
            caption: '',
            action_type: 'none',
            open_in_new_tab: true,
          });
          this.updateSliderPhotosForm();
          if (!this.isUploadingImage()) {
            this.toastService.success('Imágenes subidas exitosamente');
          }
        },
        error: (error) => {
          this.replaceSliderPhoto(upload_id, { url, upload_id, failed: true });
          this.toastService.error('Error al subir imagen: ' + error.message);
        },
      });
  }

  private replaceSliderPhoto(upload_id: string, image: SliderImage): void {
    this.sliderImages.update((arr) =>
      arr.map((current) => (current.upload_id === upload_id ? image : current)),
    );
  }

  /**
   * Remove slider image at index
   */
  removeSliderImage(index: number): void {
    this.sliderImages.update((arr) => arr.filter((_, idx) => idx !== index));
    const length = this.sliderImages().length;
    if (this.activeImageIndex() >= length) {
      this.activeImageIndex.set(Math.max(0, length - 1));
    }
    this.updateSliderPhotosForm();
  }

  /**
   * Update image metadata (title or caption)
   */
  updateImageMetadata(
    index: number,
    field: 'title' | 'caption' | 'action_label' | 'action_url',
    value: string,
  ): void {
    const current = this.sliderImages();
    if (current[index]) {
      this.sliderImages.update((arr) =>
        arr.map((v, idx) => (idx === index ? { ...v, [field]: value } : v)),
      );
      this.updateSliderPhotosForm();
    }
  }

  /**
   * Handle input event for image title
   */
  onTitleInputChange(event: Event | string): void {
    const value =
      typeof event === 'string'
        ? event
        : (event.target as HTMLInputElement).value;
    this.updateImageMetadata(this.activeImageIndex(), 'title', value);
  }

  /**
   * Handle input event for image caption
   */
  onCaptionInputChange(event: Event | string): void {
    const value =
      typeof event === 'string'
        ? event
        : (event.target as HTMLInputElement).value;
    this.updateImageMetadata(this.activeImageIndex(), 'caption', value);
  }

  updateImageAction(
    index: number,
    field: 'action_type' | 'open_in_new_tab',
    value: SliderActionType | boolean,
  ): void {
    const current = this.sliderImages();
    if (!current[index]) return;

    this.sliderImages.update((arr) =>
      arr.map((v, idx) =>
        idx === index
          ? {
              ...v,
              [field]: value,
              ...(field === 'action_type' && value === 'none'
                ? {
                    action_label: '',
                    action_url: '',
                    product_id: null,
                    category_id: null,
                    brand_id: null,
                  }
                : {}),
            }
          : v,
      ),
    );
    this.updateSliderPhotosForm();
  }

  onSliderActionTypeChange(value: string | number | null): void {
    this.updateImageAction(
      this.activeImageIndex(),
      'action_type',
      (value || 'none') as SliderActionType,
    );
  }

  onSliderTargetChange(values: (string | number)[]): void {
    const field = this.activeSliderTargetField();
    if (!field) return;
    const selectedValue = values.length > 0 ? values[values.length - 1] : null;

    this.updateImageTargetId(
      this.activeImageIndex(),
      field,
      selectedValue === null ? '' : selectedValue.toString(),
    );
  }

  updateImageTargetId(
    index: number,
    field: 'product_id' | 'category_id' | 'brand_id',
    value: string,
  ): void {
    const current = this.sliderImages();
    if (!current[index]) return;

    const numericValue = value.trim() ? Number(value) : null;
    this.sliderImages.update((arr) =>
      arr.map((v, idx) =>
        idx === index ? { ...v, [field]: numericValue || null } : v,
      ),
    );
    this.updateSliderPhotosForm();
  }

  /**
   * Set the active image for preview
   */
  setActiveImage(index: number): void {
    this.activeImageIndex.set(index);
  }

  moveHomeSection(key: HomeSectionKey, direction: -1 | 1): void {
    const sections = this.orderedHomeSections();
    const currentIndex = sections.findIndex((section) => section.key === key);
    const target = sections[currentIndex + direction];

    if (currentIndex < 0 || !target) return;

    const currentGroup = this.getHomeSectionGroup(key);
    const targetGroup = this.getHomeSectionGroup(target.key);
    const currentOrder = Number(
      currentGroup.get('sort_order')?.value ?? sections[currentIndex].defaultOrder,
    );
    const targetOrder = Number(
      targetGroup.get('sort_order')?.value ?? target.defaultOrder,
    );

    currentGroup.patchValue({ sort_order: targetOrder });
    targetGroup.patchValue({ sort_order: currentOrder });
    this.settingsForm.markAsDirty();
  }

  private getHomeSectionGroup(key: HomeSectionKey): FormGroup {
    return this.settingsForm.get(['home_sections', key]) as FormGroup;
  }

  /**
   * Reordena las secciones del inicio por drag & drop (reemplaza las flechas).
   * Toma el orden visible, aplica el movimiento y reescribe `sort_order`
   * secuencial (10, 20, 30…) en cada FormGroup para persistir el nuevo orden.
   */
  onHomeSectionDrop(event: CdkDragDrop<HomeSectionAdminItem[]>): void {
    if (event.previousIndex === event.currentIndex) return;
    const arr = [...this.orderedHomeSections()];
    moveItemInArray(arr, event.previousIndex, event.currentIndex);
    arr.forEach((item, i) => {
      this.getHomeSectionGroup(item.key).patchValue({
        sort_order: (i + 1) * 10,
      });
    });
    this.settingsForm.markAsDirty();
  }

  /**
   * Indica si una sección del inicio está habilitada. Se usa para colapsar los
   * campos de configuración cuando la sección está desactivada (el header y su
   * toggle permanecen siempre visibles). Zoneless-safe: lee formValueSignal.
   */
  isSectionEnabled(key: HomeSectionKey): boolean {
    return this.formValueSignal()?.home_sections?.[key]?.enabled !== false;
  }

  /**
   * Invierte la disponibilidad pública de la tienda y persiste de inmediato
   * (independiente del botón Guardar). Ante error revierte el control local.
   */
  toggleStoreAvailability(): void {
    const next = !this.storeAvailableControl.value;
    this.storeAvailableControl.setValue(next);

    const message = (this.unavailableMessageControl.value || '').trim();
    this.ecommerceService
      .setAvailability({
        store_available: next,
        unavailable_message: message || undefined,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.success(
            next ? 'Tienda activada' : 'Tienda desactivada',
          );
        },
        error: (error) => {
          // Revertir el estado local si el backend rechaza el cambio.
          this.storeAvailableControl.setValue(!next);
          this.toastService.error(
            'Error al actualizar la disponibilidad: ' + error.message,
          );
        },
      });
  }

  private getStoreBrandingFaviconUrl(): string | null {
    const storeSettings: any = this.store.selectSignal(selectStoreSettings)();
    return (
      storeSettings?.branding?.favicon_url ||
      storeSettings?.app?.favicon_url ||
      null
    );
  }

  /**
   * Open the shared image-source modal to set the store logo (single).
   */
  openLogoModal(): void {
    if (this.isUploadingLogo() || this.waitForSave()) return;
    this.logoModalOpen.set(true);
  }

  /**
   * Handle the cropped logo data URL emitted by the shared modal.
   * Converts it to a File, uploads via uploadSliderImage and persists the
   * returned S3 key into inicio.logo_url.
   */
  onLogoImageAdded(dataUrls: string[]): void {
    const dataUrl = dataUrls[0];
    if (!dataUrl || this.waitForSave()) return;

    const file = dataUrlToFile(dataUrl, `logo-${Date.now()}.jpg`);

    // Se ve al instante; mientras tanto se sube.
    const previous = this.logoPreview();
    this.logoPreview.set(dataUrl);
    this.failedLogo.set(null);
    this.isUploadingLogo.set(true);

    this.ecommerceService
      .uploadSliderImage(file, 'logo') // Reutilizamos el mismo servicio de subida
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.logoKey = result.key;

          const inicioGroup = this.settingsForm.get('inicio') as FormGroup;
          if (inicioGroup) {
            inicioGroup.patchValue({ logo_url: result.key });
            this.settingsForm.markAsDirty();
          }

          this.isUploadingLogo.set(false);
          this.toastService.success('Logo subido exitosamente');
        },
        error: (error) => {
          this.logoPreview.set(previous);
          this.failedLogo.set(dataUrl);
          this.isUploadingLogo.set(false);
          this.toastService.error('Error al subir el logo: ' + error.message);
        },
      });
  }

  /**
   * Remove logo
   */
  removeLogo(): void {
    this.failedLogo.set(null);
    this.logoPreview.set(null);
    this.logoKey = null;
    const inicioGroup = this.settingsForm.get('inicio') as FormGroup;
    if (inicioGroup) {
      inicioGroup.patchValue({ logo_url: '' });
      this.settingsForm.markAsDirty();
    }
  }

  /**
   * Open the shared image-source modal to set the store favicon (single).
   */
  openFaviconModal(): void {
    if (this.isUploadingFavicon() || this.waitForSave()) return;
    this.faviconModalOpen.set(true);
  }

  /**
   * Handle the cropped favicon data URL emitted by the shared modal.
   * Converts it to a File, uploads via uploadSliderImage and persists the
   * returned S3 key into inicio.favicon_url.
   */
  onFaviconImageAdded(dataUrls: string[]): void {
    const dataUrl = dataUrls[0];
    if (!dataUrl || this.waitForSave()) return;

    const file = dataUrlToFile(dataUrl, `favicon-${Date.now()}.jpg`);

    // Se ve al instante; mientras tanto se sube.
    const previous = this.faviconPreview();
    this.faviconPreview.set(dataUrl);
    this.failedFavicon.set(null);
    this.isUploadingFavicon.set(true);

    this.ecommerceService
      .uploadSliderImage(file, 'logo')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.faviconKey = result.key;

          const inicioGroup = this.settingsForm.get('inicio') as FormGroup;
          if (inicioGroup) {
            inicioGroup.patchValue({ favicon_url: result.key });
            this.settingsForm.markAsDirty();
          }

          this.isUploadingFavicon.set(false);
          this.toastService.success('Favicon subido exitosamente');
        },
        error: (error) => {
          this.faviconPreview.set(previous);
          this.failedFavicon.set(dataUrl);
          this.isUploadingFavicon.set(false);
          this.toastService.error(
            'Error al subir el favicon: ' + error.message,
          );
        },
      });
  }

  removeFavicon(): void {
    this.failedFavicon.set(null);
    this.faviconPreview.set(null);
    this.faviconKey = null;
    const inicioGroup = this.settingsForm.get('inicio') as FormGroup;
    if (inicioGroup) {
      inicioGroup.patchValue({ favicon_url: '' });
      this.settingsForm.markAsDirty();
    }
  }

  /** Las que ya están subidas: una foto a medias o fallida no se guarda. */
  private savedSliderImages(): SliderImage[] {
    return this.sliderImages().filter((image) => !image.upload_id);
  }

  /**
   * Update the form's slider photos array from sliderImages
   */
  private updateSliderPhotosForm(): void {
    const photos: SliderPhoto[] = this.savedSliderImages().map((img) => ({
      url: img.url || null,
      key: img.key || null,
      title: img.title || '',
      caption: img.caption || '',
      action_type: img.action_type || 'none',
      action_label: img.action_label || '',
      action_url: img.action_url || '',
      product_id: img.product_id ?? null,
      category_id: img.category_id ?? null,
      brand_id: img.brand_id ?? null,
      open_in_new_tab: img.open_in_new_tab ?? true,
    }));

    // Asegurarnos de que el formulario tenga los datos actualizados
    const sliderGroup = this.settingsForm.get('slider') as FormGroup;
    if (sliderGroup) {
      // Sincronizar el valor del slider en el formulario
      sliderGroup.patchValue({ photos }, { emitEvent: true });
      this.settingsForm.markAsDirty();
    }
  }

  /**
   * Validate WhatsApp checkout configuration before saving.
   * If toggle is on but numbers are empty or don't match, shows a warning and deactivates the toggle.
   */
  private async validateWhatsappCheckout(): Promise<boolean> {
    const isEnabled = this.whatsappCheckoutControl.value;
    if (!isEnabled) return true;

    const number = (this.whatsappNumberControl.value || '').trim();
    const confirm = (this.confirmWhatsappNumberControl.value || '').trim();

    if (!number || !confirm || number !== confirm) {
      await this.dialogService.confirm({
        title: 'Enviar al cliente a WhatsApp al terminar',
        message:
          !number || !confirm
            ? 'Debes ingresar y confirmar tu número de WhatsApp para activar esta opción.'
            : 'Los números de WhatsApp no coinciden. Verifica e intenta de nuevo.',
        confirmText: 'Entendido',
        cancelText: 'Cerrar',
      });
      this.whatsappCheckoutControl.setValue(false);
      this.whatsappNumberControl.setValue('');
      this.confirmWhatsappNumberControl.setValue('');
      return false;
    }

    return true;
  }

  /**
   * Submit the form
   *
   * QUI-792 — antes este método abortaba TODO el guardado si el
   * `settingsForm` principal estaba inválido (cualquier required field
   * sin tocar), incluyendo el footer — que es un form independiente
   * con su propio `valueChanges` y su propia validez. Resultado: el
   * usuario llenaba FAQs en admin, daba "Guardar Cambios", y la FAQ
   * NUNCA llegaba al backend porque la sección principal tenía un
   * error que el admin ni siquiera había tocado.
   *
   * Ahora: el footer se guarda SIEMPRE como una operación
   * independiente (PATCH parcial). Si la sección principal está
   * inválida, se notifica pero no se aborta el footer. Si la sección
   * principal está válida, se guarda el resto en el PATCH general SIN
   * repetir el footer (F-012: el footer viaja en un solo PATCH y con un
   * solo toast "Footer guardado").
   */
  async onSubmit(): Promise<void> {
    if (this.isUploadingAnyImage()) {
      this.toastService.info('Espera a que termine de subir la imagen');
      return;
    }
    // Validate WhatsApp checkout before proceeding (afecta a la sección
    // principal; el footer es independiente).
    const whatsappValid = await this.validateWhatsappCheckout();
    if (!whatsappValid) return;

    this.isSaving.set(true);

    // Resolver tokens del pitch ({tienda}/{web}) con los valores reales
    // antes de guardar: el texto guardado nunca lleva tokens resolvibles.
    const pitchValue = this.whatsappPitchControl?.value as string | null;
    if (pitchValue && pitchValue.includes('{')) {
      const resolved = this.resolvePitchVars(pitchValue);
      if (resolved !== pitchValue) {
        this.whatsappPitchControl.setValue(resolved, { emitEvent: false });
      }
    }

    this.syncInicioFromWelcomeSection();

    // Footer primero: si el principal falla por validación backend,
    // el footer ya quedó guardado y el admin no pierde su trabajo.
    const footerSaved = await this.saveFooterOnly();

    // Si la sección principal está inválida, NO seguimos con el guardado
    // general (el toast del footer ya le avisa al admin qué se guardó).
    if (this.settingsForm.invalid) {
      this.isSaving.set(false);
      if (!footerSaved) {
        this.toastService.warning(
          'Por favor verifica los datos del formulario',
        );
      }
      return;
    }

    // Preparar el objeto de configuración (strip confirm_whatsapp_number — frontend-only)
    const { confirm_whatsapp_number, ...checkoutPayload } =
      this.settingsForm.value.checkout;
    // QUI-1138: el input numérico puede entregar texto; se guarda como entero.
    if (checkoutPayload.cross_sell) {
      checkoutPayload.cross_sell = {
        ...checkoutPayload.cross_sell,
        max_items:
          Number(checkoutPayload.cross_sell.max_items) ||
          DEFAULT_CROSS_SELL_MAX_ITEMS,
      };
    }
    // F-012: si el footer ya se persistió vía saveFooterOnly(), se omite
    // del payload general para que se guarde una sola vez (un solo PATCH
    // con footer y un solo toast "Footer guardado").
    const settings: EcommerceSettings = {
      ...this.settingsForm.value,
      ...(footerSaved ? {} : { footer: this.footerSettings() }),
      catalog: catalogPayload(
        this.settingsForm.value.catalog,
        this.savedQuickFilters,
      ),
      checkout: checkoutPayload,
      inicio: {
        ...this.settingsForm.value.inicio,
        logo_url: this.logoKey || this.settingsForm.value.inicio.logo_url,
        favicon_url:
          this.faviconKey || this.settingsForm.value.inicio.favicon_url,
      },
      slider: {
        ...this.settingsForm.value.slider,
        photos: this.savedSliderImages().map((img) => ({
          url: img.key || img.url || null, // Preferir la KEY para persistencia
          key: img.key || null,
          title: img.title || '',
          caption: img.caption || '',
          action_type: img.action_type || 'none',
          action_label: img.action_label || '',
          action_url: img.action_url || '',
          product_id: img.product_id ?? null,
          category_id: img.category_id ?? null,
          brand_id: img.brand_id ?? null,
          open_in_new_tab: img.open_in_new_tab ?? true,
        })),
      },
    };

    this.ecommerceService
      .updateSettings(settings)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (savedSettings) => {
          const message = this.isSetupMode()
            ? 'Tienda e-commerce configurada exitosamente'
            : 'Configuración actualizada exitosamente';

          this.toastService.success(message);
          this.settingsForm.markAsPristine();
          this.savedQuickFilters =
            settings.catalog?.enable_quick_filters === true;
          this.keepGeneratedFavicon(savedSettings);

          // If we were in setup mode, transition to edit mode
          if (this.isSetupMode()) {
            this.isSetupMode.set(false);
            this.isEditMode.set(true);

            // Reload to get the saved configuration
            this.loadSettings();
          }

          this.isSaving.set(false);

          // Si no hay métodos de envío, mostrar modal de redirección
          if (this.hasShippingMethods() === false) {
            this.showShippingRedirectModal();
          }
        },
        error: (error) => {
          this.toastService.error('Error al guardar: ' + error.message);
          this.isSaving.set(false);
        },
      });
  }

  /**
   * The server makes the online icon from a new logo. Without its key here, the
   * next save would send the previous icon back.
   */
  private keepGeneratedFavicon(saved: EcommerceSettings): void {
    const key = saved?.inicio?.favicon_url;
    if (!key?.includes('/favicons/ecommerce/')) return;
    this.faviconKey = key;
    if (this.logoPreview()) this.faviconPreview.set(this.logoPreview());
    this.settingsForm.get('inicio')?.patchValue({ favicon_url: key }, { emitEvent: false });
  }

  /**
   * Reset the form
   */
  onReset(): void {
    if (this.isSetupMode()) {
      this.loadTemplate();
    } else {
      this.loadSettings();
    }
    this.settingsForm.markAsPristine();
  }

  /**
   * Open the Ecommerce store in a new tab
   */
  openEcommerceStore(): void {
    const ecommerceUrl = this.ecommerceUrl();
    if (ecommerceUrl) {
      window.open(ecommerceUrl, '_blank', 'noopener,noreferrer');
    } else {
      this.toastService.warning('No se pudo obtener la URL de la tienda');
    }
  }

  generateEcommerceQr(): void {
    if (!this.ecommerceUrl() && !this.isEditMode()) {
      this.toastService.warning(
        'Guarda la configuración antes de generar el QR',
      );
      return;
    }

    this.isGeneratingQr.set(true);
    this.ecommerceService
      .generateQrCode()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (qr) => {
          this.ecommerceUrl.set(qr.ecommerceUrl);
          this.ecommerceQrTargetUrl.set(qr.qrCodeUrl);
          this.ecommerceQrCodeDataUrl.set(qr.qrCodeDataUrl);
          this.ecommerceQrGeneratedAt.set(qr.qrCodeGeneratedAt);
          this.ecommerceQrStale.set(false);
          this.isGeneratingQr.set(false);
          this.toastService.success('QR generado exitosamente');
        },
        error: (error) => {
          this.isGeneratingQr.set(false);
          this.toastService.error('Error al generar QR: ' + error.message);
        },
      });
  }

  downloadEcommerceQr(): void {
    const qr = this.ecommerceQrCodeDataUrl();
    if (!qr || typeof document === 'undefined') return;

    const link = document.createElement('a');
    link.href = qr;
    link.download = 'qr-tienda-online.png';
    link.click();
  }

  copyEcommerceQrLink(): void {
    const url = this.ecommerceQrTargetUrl() || this.ecommerceUrl();
    if (!url) return;

    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(url)
        .then(() => this.toastService.success('Link copiado'))
        .catch(() => this.copyEcommerceQrLinkFallback(url));
      return;
    }

    this.copyEcommerceQrLinkFallback(url);
  }

  openEcommerceQrLink(): void {
    const url = this.ecommerceQrTargetUrl() || this.ecommerceUrl();
    if (!url || typeof window === 'undefined') return;

    window.open(url, '_blank', 'noopener,noreferrer');
  }

  private copyEcommerceQrLinkFallback(url: string): void {
    if (typeof document === 'undefined') {
      this.toastService.error('No se pudo copiar el link');
      return;
    }

    const textarea = document.createElement('textarea');
    textarea.value = url;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();

    try {
      const copied = document.execCommand('copy');
      if (copied) {
        this.toastService.success('Link copiado');
      } else {
        this.toastService.error('No se pudo copiar el link');
      }
    } finally {
      document.body.removeChild(textarea);
    }
  }

  formatQrGeneratedAt(): string {
    const generatedAt = this.ecommerceQrGeneratedAt();
    if (!generatedAt) return '';

    return new Date(generatedAt).toLocaleString('es-CO', panelHour({
      dateStyle: 'medium',
      timeStyle: 'short',
    }));
  }

  onHeaderAction(actionId: string): void {
    if (actionId === 'reset') this.onReset();
    else if (actionId === 'share') this.isShareModalOpen.set(true);
    else if (actionId === 'open') this.openEcommerceStore();
    else if (actionId === 'save') this.onSubmit();
  }

  /**
   * Handle footer settings changes from FooterSettingsFormComponent
   */
  onFooterChange(footer: FooterSettings): void {
    this.footerSettings.set(footer);
    this.settingsForm.markAsDirty();
  }

  /**
   * PATCH independiente del footer. El backend hace merge profundo
   * (`{...existingEcommerce, ...processedDto}`) — enviar solo
   * `{footer: ...}` deja el resto intacto y reemplaza/mergea el footer.
   *
   * Devuelve `true` si se envió OK, `false` si no había nada que
   * guardar (footer vacío o sin signal) o si falló el backend.
   */
  private async saveFooterOnly(): Promise<boolean> {
    const footer = this.footerSettings();
    if (!footer) return false;

    try {
      await firstValueFrom(
        this.ecommerceService.updateSettings({ footer } as EcommerceSettings),
      );
      this.toastService.success('Footer guardado');
      return true;
    } catch (err) {
      this.toastService.error(
        'No pudimos guardar los cambios del footer',
      );
      return false;
    }
  }

  private hydrateWelcomeSection(config?: EcommerceSettings): void {
    const welcome = config?.home_sections?.welcome;
    if (welcome) return;

    const title = config?.inicio?.titulo?.trim() || '';
    const subtitle = config?.inicio?.parrafo?.trim() || '';
    if (!title && !subtitle) return;

    this.getHomeSectionGroup('welcome').patchValue(
      {
        enabled: true,
        title,
        subtitle,
      },
      { emitEvent: false },
    );
  }

  private syncInicioFromWelcomeSection(): void {
    const inicio = this.settingsForm.get('inicio');
    const welcome = this.getHomeSectionGroup('welcome');
    if (!inicio || !welcome) return;

    inicio.patchValue(
      {
        titulo: welcome.get('title')?.value || '',
        parrafo: welcome.get('subtitle')?.value || '',
      },
      { emitEvent: false },
    );
  }

  /**
   * Sync color picker native input with FormControl
   */
  onColorPickerChange(controlName: string, event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    const coloresGroup = this.settingsForm.get('inicio.colores') as FormGroup;
    coloresGroup.get(controlName)?.setValue(value);
    this.settingsForm.markAsDirty();
  }

  /**
   * Sincronizar colores desde el branding de la tienda (source of truth)
   */
  syncColorsFromBranding(): void {
    const storeSettings: any = this.store.selectSignal(selectStoreSettings)();
    const branding = storeSettings?.branding;

    if (!branding) {
      this.toastService.warning('No se encontró configuración de branding');
      return;
    }

    const coloresGroup = this.settingsForm.get('inicio.colores') as FormGroup;
    if (coloresGroup) {
      coloresGroup.patchValue({
        primary_color: branding.primary_color || VENDIX_BRAND_COLORS.primary,
        secondary_color: branding.secondary_color || VENDIX_BRAND_COLORS.secondary,
        accent_color: branding.accent_color || VENDIX_BRAND_COLORS.accent,
      });
      this.settingsForm.markAsDirty();
      this.toastService.success(
        'Colores sincronizados desde el branding de la tienda',
      );
    }
  }
}
