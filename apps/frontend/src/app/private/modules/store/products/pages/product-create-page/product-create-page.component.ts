import { ProviderNamePipe } from '../../../../../../shared/pipes/provider-name/provider-name.pipe';
import { providerDisplayName } from '../../../../../../shared/utils/provider-display-name';
import {
  afterNextRender,
  Component,
  computed,
  effect,
  signal,
  inject,
  DestroyRef,
  untracked,
  viewChild,
} from '@angular/core';
import { ManufacturingPlantsService } from '../../../manufacturing/services/manufacturing-plants.service';
import {
  productionSiteMissing,
  productionSiteOptions,
  productionSiteRequired,
  productionSiteVisible,
} from '../../../../../../shared/utils/production-site.util';
import { HttpClient } from '@angular/common/http';
import { DatePipe, DecimalPipe, KeyValuePipe } from '@angular/common';
import { toSignal, takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { KdsStationsService } from '../../../restaurant-ops/kds/services';
import { KitchenTicketPrintService } from '../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import type { KdsStation } from '../../../restaurant-ops/kds/interfaces';
import { map, startWith, switchMap, finalize } from 'rxjs/operators';
import { RouterModule, ActivatedRoute, Router, Params } from '@angular/router';
import {
  FormBuilder,
  FormGroup,
  ReactiveFormsModule,
  FormsModule, // Added FormsModule
  Validators,
  FormControl,
} from '@angular/forms';
import {
  ButtonComponent,
  InputComponent,
  InputButtonsComponent,
  ToastService,
  IconComponent,
  SelectorComponent,
  SelectorOption,
  MultiSelectorComponent,
  MultiSelectorOption,
  TextareaComponent,
  ModalComponent,
  DialogService,
  SettingToggleComponent,
  StickyHeaderComponent,
  StickyHeaderActionButton,
  BadgeComponent,
  TooltipComponent,
  TaxInclusiveChipComponent,
  AlertBannerComponent,
} from '../../../../../../shared/components';
import {
  CurrencyPipe,
  CurrencyFormatService,
} from '../../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { FiscalGateService } from '../../../../../../core/services/fiscal-gate.service';
import {
  CreateProductDto,
  CreateProductImageDto,
  ProductCategory,
  Brand,
  Product,
  ProductState,
  SaleUomRead,
  TaxCategory,
} from '../../interfaces';
import {
  PRODUCT_DELETED_MESSAGE,
  ProductsService,
} from '../../services/products.service';
import { DataCollectionTemplatesService } from '../../../data-collection/services/data-collection-templates.service';
import { CategoriesService } from '../../services/categories.service';
import { BrandsService } from '../../services/brands.service';
import { TaxesService } from '../../services/taxes.service';
import { ReservationsService } from '../../../reservations/services/reservations.service';
import { ServiceProvider } from '../../../reservations/interfaces/reservation.interface';
import {
  buildServiceProviderOptions,
  serviceProviderErrorMessage,
} from '../../utils/service-provider-options.util';
import { CategoryQuickCreateComponent } from '../../components/category-quick-create.component';
import { BrandQuickCreateComponent } from '../../components/brand-quick-create.component';
import { TaxQuickCreateComponent } from '../../components/tax-quick-create.component';
import { FiscalCategoryPickerComponent } from '../../components/fiscal-category-picker.component';
import { TaxPrefill, withCreatedTax } from '../../utils/fiscal-category.util';
import { AccountCodeSelectComponent } from '../../components/account-code-select.component';
import { ProductImageSourceModalComponent } from '../../components/product-image-source-modal.component';
import { ProductImageUploadStatusComponent } from '../../components/product-image-upload-status.component';
import {
  PhotoReferences,
  ProductImageUploads,
} from '../../services/product-image-uploads.service';
import {
  AttachedPhoto,
  MissingPhoto,
  ProductMissingPhotos,
  isSamePhoto,
} from '../../services/product-missing-photos.service';
import { ProductImageAiEnhanceModalComponent } from '../../components/product-image-ai-enhance-modal.component';
import { AdjustmentCreateModalComponent } from '../../../inventory/operations/components/adjustment-create-modal.component';
import { InventoryService } from '../../../inventory/services/inventory.service';
import {
  ProductReservationsComponent,
  resolveReservedIndicator,
} from '../../components/product-reservations/product-reservations.component';
import {
  ComboItemRow,
  ComboItemsEditorComponent,
} from '../../components/combo-items-editor/combo-items-editor.component';
import {
  BatchCreateAdjustmentsRequest,
  PreselectedProduct,
} from '../../../inventory/interfaces';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { taxCategoryBlockReason } from '../../utils/product-tax-combination.util';
import {
  buildTaxInclusivePayload,
  catalogInclusiveDefault,
  estimateNetBase,
  estimatePriceWithTax,
  hydrateTaxInclusiveMap,
  normalizeTaxInclusiveMap,
  parseTaxRateFraction,
  resolveTaxInclusive,
  withoutTaxFromMap,
} from '../../utils/product-tax-inclusive.util';
import { ProductUtils } from '../../utils/product.utils';
import { deliveryChoiceOf, deliveryPayload } from '../../utils/product-kds-delivery.util';
import { getVariantStockRequirements } from '../../utils/variant-stock-requirements.util';
import {
  describePriceTierRule,
  tierFallbackPackagePrice,
} from '../../../price-tiers/utils/price-tier-rule.util';
import {
  followBasePrice,
  variantPriceOverrideToSend,
} from '../../utils/variant-price-inheritance.util';
import { ValidationUtils } from '../../utils/validation.utils';
import {
  priceScaleFor,
  PriceAnchor,
  rescalePriceAnchored,
  rescaleTierOverrides,
  countRescalableTierOverrides,
  countFixedPerUnitTierRules,
} from '../../utils/sale-uom-principal.util';
import { PromotionsService } from '../../../marketing/promotions/services/promotions.service';
import { PosBarcodeService } from '../../../pos/services/pos-barcode.service';
import { environment } from '../../../../../../../environments/environment';
import { saleLessThanBaseValidator, uomDimensionMatchValidator, notBlankValidator } from '../../utils/product-validators';
import { UomService, UnitOfMeasure, UomApiResponse } from '../../../inventory/services';
import {
  costPerPrincipal,
  costPerStockUnit,
  emptySaleUnitState,
  fromProduct as saleUnitFromProduct,
  isMassPrincipal,
  PIECE,
  SaleUnitFormState,
  SaleUnitPayload,
  SaleUnitPrincipal,
  SaleUnitProductLike,
  summaryText as saleUnitSummaryText,
  toPayload as saleUnitToPayload,
  violations as saleUnitViolations,
} from '../../utils/sale-unit-form.util';
import {
  PrincipalChange,
  PrincipalChangeGuard,
  SaleUnitSectionComponent,
} from '../../components/sale-unit-section/sale-unit-section.component';
import { ServicePlanSectionComponent } from '../../components/service-plan-section/service-plan-section.component';
import { ServiceConfigBlockComponent } from '../../components/service-config-block/service-config-block.component';
import { parseDurationAmount, planDaysOf } from '../../../../../../shared/utils/service-rules.util';
import {
  durationInUnit,
  initialPlanPriceMode,
  isDayLongService,
  isPackageUnsaved,
  variantDurationError,
  DURATION_INTEGER_MESSAGE,
  perHourPriceFromTotal,
  perHourTotal,
  pricingTypeEffect,
  serviceDurationMinutes,
  serviceHours,
} from '../../utils/service-config.util';
import { serviceAgendaVisibility } from '../../utils/service-agenda-visibility.util';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import {
  PriceTiersService,
  isPriceTierOverrideApiError,
} from '../../../price-tiers/services/price-tiers.service';
import { PriceTierCacheService } from '../../../price-tiers/services/price-tier-cache.service';
import {
  PriceTier,
  ProductPriceTierOverride,
} from '../../../price-tiers/interfaces';
import { resolvePackSize } from '../../../../../../shared/services/pricing/packaging.util';
import { forkJoin, of } from 'rxjs';
import { catchError } from 'rxjs/operators';
// QUI-431 — Serial-number summary + full management modal.
import {
  SerialNumbersService,
  SerialSummary,
} from '../../../serial-numbers/services/serial-numbers.service';
import { ProductSerialsManagerModalComponent } from '../../../serial-numbers/components/product-serials-manager-modal/product-serials-manager-modal.component';
import { TemplateAssignmentComponent } from '../../../../../../shared/components/template-assignment/template-assignment.component';
import { ImportCreatedBadgeComponent } from '../../../settings/imports/components/import-created-badge/import-created-badge.component';
import { SaveRequirementsModalComponent } from '../../../../../../shared/components/save-requirements-modal/save-requirements-modal.component';
import { SaveRequirement } from '../../../../../../shared/components/save-requirements-modal/save-requirements.interface';
import { readProductListReturnParams } from '../../utils/product-list-url.util';
import { mapBackendErrorToRequirements } from '../../utils/product-save-requirements';
import {
  buildStockReservedRequirement,
  findReservedInventoryChanges,
  InventoryFieldsSnapshot,
  ReservedInventoryField,
} from '../../utils/reserved-inventory-change.util';
import {
  effectiveUsageNature,
  ProductUsageNature,
  USAGE_NATURE_HELP,
  USAGE_NATURE_LABELS,
  USAGE_NATURE_ORDER,
} from '../../utils/usage-nature.util';
import {
  carriesCost,
  costPerPurchaseUnit,
  formatUnitCost,
  resolveUnitCost,
} from '../../utils/unit-cost.util';
import { REVENUE_ACCOUNT_PREFIXES } from '../../../../../../shared/utils/account-prefixes';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';

interface VariantAttribute {
  name: string;
  values: string[];
}

interface GeneratedVariant {
  id?: number;
  sku: string;
  barcode?: string;
  name: string;
  price: number;
  cost_price: number;
  profit_margin: number;
  is_on_sale: boolean;
  sale_price: number;
  stock: number;
  attributes: Record<string, string>;
  image_url?: string;
  image_file?: File;
  image_id?: number;
  /** Fotos que tenía antes de la actual, de la más reciente a la más vieja. */
  previous_images?: string[];
  /** Fila de la foto guardada mientras `image_url` es una sin guardar. */
  saved_image_id?: number;
  track_inventory_override?: boolean | null;
  /**
   * Subcuenta PUC propia de la variante. GANA sobre la del producto: la
   * variante es la unidad que realmente se factura. `null` ⇒ hereda del
   * producto, y si el producto tampoco la declara, cae al ingreso por defecto.
   */
  account_code?: string | null;
  /**
   * Service variants only (S2): duration typed as amount + unit. Both empty =
   * inherit the product's duration. Stored as minutes on save.
   */
  duration_amount?: number | null;
  duration_unit?: string;
}

export type { GeneratedVariant };

/**
 * One row in the per-product Price Tier overrides table.
 * Combines the tier definition with the optional override price persisted in
 * `product_price_tier_overrides`. `dirty` tracks whether the user has
 * mutated the value relative to what came from the API.
 *
 * MVP DECISION: overrides apply at the PRODUCT level only. Variants inherit
 * the product's tier overrides. TODO Phase 5/6: extend to per-variant
 * overrides if customer demand validates it.
 */
interface PriceTierOverrideRow {
  tier: PriceTier;
  enabled: boolean;
  initial_enabled: boolean;
  // null/undefined => no override stored; the tier's discount_percentage applies.
  override_price: number | null;
  // Snapshot of the persisted value to detect dirty edits on save.
  initial_override_price: number | null;
  // Per-product override of units-per-package (packaging cascade). null => inherit tier default.
  override_units_per_package: number | null;
  // Snapshot of the persisted units-per-package to detect dirty edits on save.
  initial_override_units_per_package: number | null;
  /**
   * Presentación por defecto del producto: la que rige en TODA superficie de
   * venta (tienda online, POS, cotizaciones). Solo una fila puede tenerlo, y
   * solo si la tarifa es `sale_unit` — elegir entre varias es exclusivo del POS.
   */
  is_default: boolean;
  initial_is_default: boolean;
  /**
   * Código de barras de ESTA presentación (QUI-648 fase 2). El código identifica
   * el par (producto, presentación): pistolear la caja no puede devolver el
   * precio de la unidad suelta. `null`/`''` => sin código.
   */
  barcode: string | null;
  /** Snapshot persistido para diffear en el guardado. */
  initial_barcode: string | null;
  /**
   * Mensaje del 409 `PROD_BARCODE_DUP_001` tal como lo redactó el backend (él
   * distingue si el choque fue con un producto, una variante u otra
   * presentación). Se pinta bajo el input y NUNCA se limpia lo que el usuario
   * escribió: el comerciante necesita ver el código que colisionó para
   * corregirlo.
   */
  barcode_error: string | null;
}

/**
 * C3 (H11): label of the chip for a tax category the product still has but the
 * sales-tax list no longer offers (e.g. legacy ICA). The backend still charges
 * it, so the chip says so and asks the user to remove it.
 */
export function legacyTaxChipLabel(
  info: { name?: string; tax_type?: string | null } | undefined,
): string {
  const type = (info?.tax_type ?? '').toLowerCase();
  const base = type === 'ica' ? 'ICA' : info?.name?.trim() || 'Impuesto';
  return `${base} (ya no se ofrece; se sigue cobrando hasta que lo quites)`;
}

/** Shape of `product_tax_assignments` rows the page reads (C3). */
export interface ProductTaxAssignmentLike {
  tax_category_id?: number;
  tax_categories?: {
    name?: string;
    tax_type?: string | null;
    tax_rates?: { rate?: unknown }[];
  } | null;
}

/**
 * C3 (H12): chips for assigned tax categories the sales-tax list does not
 * offer. When the categories list failed to load, nothing is known as «listed»,
 * so only the legacy ICA assignments (identified by their own `tax_type`) get a
 * chip; normal taxes are not mislabeled as legacy.
 */
export function computeHiddenTaxAssignments(
  selectedIds: number[],
  listedIds: Set<number>,
  meta: Record<number, { name?: string; tax_type?: string | null }>,
  state: 'loaded' | 'failed' | 'pending',
): { id: number; label: string }[] {
  if (state === 'pending') return [];
  return selectedIds
    .filter((id) =>
      state === 'loaded'
        ? !listedIds.has(id)
        : (meta[id]?.tax_type ?? '').toLowerCase() === 'ica',
    )
    .map((id) => ({ id, label: legacyTaxChipLabel(meta[id]) }));
}

/**
 * QUI-1097 — options of the «Estado» selector in Crear/Editar producto.
 * «Archivado» = eliminado: it is never offered here (not even read-only).
 */
export const PRODUCT_STATE_BUTTON_OPTIONS: { value: string; label: string }[] = [
  { value: ProductState.ACTIVE, label: 'Activo' },
  { value: ProductState.INACTIVE, label: 'Inactivo' },
];

@Component({
  selector: 'app-product-create-page',
  standalone: true,
  imports: [PanelDatePipe, ProviderNamePipe, ProductReservationsComponent, ComboItemsEditorComponent, TemplateAssignmentComponent,
    RouterModule,
    AlertBannerComponent,
    ReactiveFormsModule,
    FormsModule,
    ButtonComponent,
    InputComponent,
    InputButtonsComponent,
    IconComponent,
    SelectorComponent,
    MultiSelectorComponent,
    SaleUnitSectionComponent,
    ServicePlanSectionComponent,
    ServiceConfigBlockComponent,
    TextareaComponent,
    ModalComponent,
    SettingToggleComponent,
    CategoryQuickCreateComponent,
    BrandQuickCreateComponent,
    TaxQuickCreateComponent,
    FiscalCategoryPickerComponent,
    ProductImageSourceModalComponent,
    ProductImageUploadStatusComponent,
    ProductImageAiEnhanceModalComponent,
    AdjustmentCreateModalComponent,
    StickyHeaderComponent,
    CurrencyPipe,
    BadgeComponent,
    TooltipComponent,
    DatePipe,
    DecimalPipe,
    KeyValuePipe,
    ProductSerialsManagerModalComponent,
    SaveRequirementsModalComponent,
    AccountCodeSelectComponent,
    TaxInclusiveChipComponent,
    ImportCreatedBadgeComponent,
  ],
  providers: [ProductImageUploads],
  templateUrl: './product-create-page.component.html',
  styles: [
    `
      /* ── AI Generate Button (subscription card style) ── */
      .ai-generate-btn {
        display: inline-flex;
        align-items: center;
        padding: 2px 6px;
        border-radius: 5px;
        border: 1px solid rgba(var(--color-primary-rgb), var(--dark-ai-share, 0.4));
        font-size: 8px;
        background: linear-gradient(
          135deg,
          rgba(var(--color-primary-rgb), var(--dark-ai-share, 0.5)) 0%,
          rgba(var(--color-secondary-rgb, var(--color-primary-rgb)), var(--dark-ai-share, 0.65)) 25%,
          rgba(var(--color-primary-rgb), var(--dark-ai-share, 0.4)) 50%,
          rgba(var(--color-secondary-rgb, var(--color-primary-rgb)), var(--dark-ai-share, 0.7)) 75%,
          rgba(var(--color-primary-rgb), var(--dark-ai-share, 0.55)) 100%
        );
        background-color: var(--dark-on-fill, transparent);
        background-size: 200% 200%;
        animation: ai-shimmer 3s ease-in-out infinite;
        color: white;
        cursor: pointer;
        transition: all 0.3s ease;
        box-shadow:
          inset 0 1px 0 rgba(255, 255, 255, 0.1),
          0 2px 8px rgba(var(--color-primary-rgb), 0.3);
        text-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
      }

      .ai-generate-btn:hover,
      .ai-description-wrapper:hover .ai-generate-btn {
        background: linear-gradient(
          135deg,
          var(--color-primary) 0%,
          color-mix(in srgb, var(--color-primary), white 20%) 25%,
          var(--color-primary) 50%,
          color-mix(in srgb, var(--color-primary), black 15%) 75%,
          var(--color-primary) 100%
        );
        color: var(--dark-on-primary, white);
        background-size: 200% 200%;
        animation: ai-shimmer 2s ease-in-out infinite;
        box-shadow:
          inset 0 1px 0 rgba(255, 255, 255, 0.2),
          0 4px 16px rgba(var(--color-primary-rgb), 0.5),
          0 0 28px rgba(var(--color-primary-rgb), 0.5);
        transform: translateY(-1px);
      }

      .ai-generate-btn:disabled {
        cursor: not-allowed;
        transform: none;
        animation: ai-shimmer 1.5s ease-in-out infinite;
      }

      .ai-image-action-btn {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 8px 10px;
        border-radius: 9999px;
        border: 1px solid rgba(var(--color-primary-rgb), 0.35);
        font-size: 11px;
        font-weight: 700;
        line-height: 1;
        color: #fff;
        background: var(--dark-hero, linear-gradient(
          135deg,
          rgba(var(--color-primary-rgb), 0.9) 0%,
          rgba(var(--color-secondary-rgb, var(--color-primary-rgb)), 0.95) 100%
        ));
        box-shadow: 0 8px 20px rgba(var(--color-primary-rgb), 0.28);
        transition:
          opacity 0.2s ease,
          transform 0.2s ease,
          box-shadow 0.2s ease;
      }

      .ai-image-action-btn:hover {
        transform: scale(1.08);
        box-shadow: 0 10px 24px rgba(var(--color-primary-rgb), 0.38);
      }

      /* ── Hover propagation: button hover → label + textarea ── */
      .ai-description-wrapper .ai-label {
        transition: all 0.4s ease;
      }

      .ai-description-wrapper .ai-textarea-wrapper {
        transition: all 0.4s ease;
        border-radius: 12px;
        padding: 2px;
        background: transparent;
      }

      .ai-description-wrapper:has(.ai-generate-btn:hover:not(:disabled))
        .ai-label {
        background: linear-gradient(
          90deg,
          rgba(var(--color-primary-rgb), 1) 0%,
          var(--dark-ink-info, rgba(var(--color-secondary-rgb, var(--color-primary-rgb)), 1)) 50%,
          rgba(var(--color-primary-rgb), 1) 100%
        );
        background-size: 200% 100%;
        animation: ai-shimmer 2s ease-in-out infinite;
        -webkit-background-clip: text;
        background-clip: text;
        -webkit-text-fill-color: transparent;
        font-weight: 600;
      }

      .ai-description-wrapper:has(.ai-generate-btn:hover:not(:disabled))
        .ai-textarea-wrapper {
        position: relative;
        border-radius: 12px;
        padding: 2px;
        background: linear-gradient(
          135deg,
          rgba(var(--color-primary-rgb), 0.4) 0%,
          rgba(var(--color-secondary-rgb, var(--color-primary-rgb)), 0.6) 25%,
          rgba(var(--color-primary-rgb), 0.3) 50%,
          rgba(var(--color-secondary-rgb, var(--color-primary-rgb)), 0.6) 75%,
          rgba(var(--color-primary-rgb), 0.4) 100%
        );
        background-size: 300% 300%;
        animation: ai-outline-flow 2s ease-in-out infinite;
      }

      .ai-description-wrapper:has(.ai-generate-btn:hover:not(:disabled))
        .ai-textarea-wrapper
        ::ng-deep
        textarea {
        border: none !important;
        border-radius: 10px;
      }

      /* ── Tooltip ── */
      .ai-tooltip {
        position: absolute;
        bottom: calc(100% + 8px);
        right: 0;
        padding: 6px 12px;
        border-radius: 8px;
        background: var(--dark-hero, linear-gradient(
          135deg,
          rgba(var(--color-primary-rgb), 0.85) 0%,
          rgba(var(--color-primary-rgb), 0.95) 50%,
          rgba(var(--color-primary-rgb), 0.85) 100%
        ));
        background-size: 200% 200%;
        animation: ai-shimmer 3s ease-in-out infinite;
        color: white;
        font-size: 11px;
        white-space: nowrap;
        opacity: 0;
        pointer-events: none;
        transition:
          opacity 0.2s ease,
          transform 0.2s ease;
        transform: translateY(4px);
        border: 1px solid rgba(255, 255, 255, 0.2);
        box-shadow:
          0 4px 12px rgba(0, 0, 0, 0.25),
          inset 0 1px 1px rgba(255, 255, 255, 0.15);
      }

      .ai-generate-btn:hover .ai-tooltip {
        opacity: 1;
        transform: translateY(0);
      }

      /* ── Generating State: animated outline on textarea ── */
      .ai-generating .ai-textarea-wrapper,
      .ai-description-wrapper:hover .ai-textarea-wrapper {
        position: relative;
        border-radius: 12px;
        padding: 2px;
        background: linear-gradient(
          135deg,
          rgba(var(--color-primary-rgb), 0.6) 0%,
          rgba(var(--color-secondary-rgb, var(--color-primary-rgb)), 0.8) 25%,
          rgba(var(--color-primary-rgb), 0.4) 50%,
          rgba(var(--color-secondary-rgb, var(--color-primary-rgb)), 0.9) 75%,
          rgba(var(--color-primary-rgb), 0.5) 100%
        );
        background-size: 300% 300%;
        animation: ai-outline-flow 2s ease-in-out infinite;
      }

      .ai-generating .ai-textarea-wrapper ::ng-deep textarea,
      .ai-description-wrapper:hover .ai-textarea-wrapper ::ng-deep textarea {
        border: none !important;
        border-radius: 10px;
      }

      .ai-generating .ai-label,
      .ai-description-wrapper:hover .ai-label {
        background: linear-gradient(
          90deg,
          rgba(var(--color-primary-rgb), 1) 0%,
          var(--dark-ink-info, rgba(var(--color-secondary-rgb, var(--color-primary-rgb)), 1)) 50%,
          rgba(var(--color-primary-rgb), 1) 100%
        );
        background-size: 200% 100%;
        animation: ai-shimmer 2s ease-in-out infinite;
        -webkit-background-clip: text;
        background-clip: text;
        -webkit-text-fill-color: transparent;
        font-weight: 600;
      }

      @keyframes ai-shimmer {
        0% {
          background-position: 0% 50%;
        }
        50% {
          background-position: 100% 50%;
        }
        100% {
          background-position: 0% 50%;
        }
      }

      @keyframes ai-outline-flow {
        0% {
          background-position: 0% 50%;
        }
        50% {
          background-position: 100% 50%;
        }
        100% {
          background-position: 0% 50%;
        }
      }

      /* ── Inline tooltip help icon (styled tooltip, not native [title]) ── */
      .help-icon-inline {
        position: relative;
        display: inline-flex;
        align-items: center;
        cursor: help;
        transition: color 0.2s ease;
      }

      .help-icon-inline[data-tooltip]:hover::after {
        content: attr(data-tooltip);
        position: absolute;
        bottom: 100%;
        left: 50%;
        transform: translateX(-50%);
        padding: 0.375rem 0.5rem;
        background: var(--color-text-primary);
        color: var(--color-surface);
        font-size: var(--fs-xs);
        border-radius: var(--radius-sm);
        white-space: normal;
        box-shadow: var(--shadow-md);
        z-index: 50;
        margin-bottom: 0.375rem;
        pointer-events: none;
        max-width: 280px;
        width: max-content;
        text-align: center;
        line-height: 1.4;
      }

      .help-icon-inline[data-tooltip]:hover::before {
        content: '';
        position: absolute;
        bottom: 100%;
        left: 50%;
        transform: translateX(-50%);
        border: 4px solid transparent;
        border-top-color: var(--color-text-primary);
        margin-bottom: -0.125rem;
        z-index: 50;
        pointer-events: none;
      }
    `,
  ],
})
export class ProductCreatePageComponent {
  /** Prefijos PUC de ingreso (41/42 sin 4175): fuente única en `shared/utils/account-prefixes`. */
  readonly revenueAccountPrefixes = REVENUE_ACCOUNT_PREFIXES;

  private fb = inject(FormBuilder);
  /** Sube cada foto apenas se elige; al guardar solo viaja su clave. */
  private readonly imageUploads = inject(ProductImageUploads);
  private readonly missingPhotos = inject(ProductMissingPhotos);
  private productsService = inject(ProductsService);
  private categoriesService = inject(CategoriesService);
  private brandsService = inject(BrandsService);
  private taxesService = inject(TaxesService);
  private toastService = inject(ToastService);
  private inventoryService = inject(InventoryService);
  private router = inject(Router);
  private route = inject(ActivatedRoute);
  /**
   * Release-853 paso 12 y QUI-1331 — volver (botón atrás, guardar o error de
   * carga) conserva la página, la búsqueda y los filtros con los que se salió
   * del listado (`fromPage`/`fromFilters`). Si no se vino desde el listado no
   * se mandan queryParams. Estático: el snapshot no cambia mientras la página
   * vive, así que no necesita signal.
   */
  readonly listBackQueryParams: Params | undefined = readProductListReturnParams(
    this.route.snapshot.queryParams,
  );
  private dialogService = inject(DialogService);
  private currencyService = inject(CurrencyFormatService);
  private promotionsService = inject(PromotionsService);
  private reservationsService = inject(ReservationsService);
  private priceTiersService = inject(PriceTiersService);
  private priceTierCache = inject(PriceTierCacheService);
  private http = inject(HttpClient);
  private dataCollectionTemplatesService = inject(DataCollectionTemplatesService);
  private destroyRef = inject(DestroyRef);
  /** QUI-651 — estaciones de KDS para el selector del plato preparado. */
  private readonly kdsStationsService = inject(KdsStationsService);
  private readonly kitchenTicketPrint = inject(KitchenTicketPrintService);
  /** Cocina fisica: la estacion KDS se oculta en el form (el dato se conserva). */
  readonly isPhysicalKitchen = this.kitchenTicketPrint.isPhysicalKitchen;
  readonly isHybridKitchen = this.kitchenTicketPrint.isHybridKitchen;
  private barcodeService = inject(PosBarcodeService);
  private readonly authFacade = inject(AuthFacade);
  private readonly fiscalGate = inject(FiscalGateService);
  private readonly uomService = inject(UomService);
  private readonly serialNumbersService = inject(SerialNumbersService);

  /**
   * Industrias EFECTIVAS de la tienda, con la MISMA cascada de fuentes que
   * `MenuFilterService` (core/services/menu-filter.service.ts):
   *   1. store_settings.general.industries — fuente de verdad, se actualiza al
   *      guardar en Ajustes → General (live, no requiere re-login).
   *   2. user.store.industries — snapshot de login (puede no traer el campo si
   *      el whitelist de `cleanStore` aún no lo incluye).
   *   3. ['retail'] — default canónico (columna DB + settings default).
   * Antes leía solo (1)→userIndustries$ login y devolvía [] cuando el campo
   * faltaba, ocultando "Plato preparado" en tiendas restaurante.
   */
  private readonly storeSettings = toSignal(this.authFacade.storeSettings$, {
    initialValue: null as {
      general?: { industries?: string[] };
      inventory?: { low_stock_threshold?: number };
      pos?: {
        barcode_scanner?: {
          variable_barcodes?: { enabled?: boolean };
        };
      };
    } | null,
  });

  readonly defaultLowStockThreshold = computed<number>(() => {
    const threshold = this.storeSettings()?.inventory?.low_stock_threshold;
    return typeof threshold === 'number' && threshold >= 0 ? threshold : 10;
  });

  readonly defaultLowStockThresholdPlaceholder = computed<string>(() => {
    return `Por defecto de la tienda (${this.defaultLowStockThreshold()})`;
  });

  readonly effectiveProductLowStockThreshold = computed<number>(() => {
    const formVal = this.minStockFormValue();
    const num = Number(formVal);
    if (
      formVal !== null &&
      formVal !== undefined &&
      formVal !== '' &&
      Number.isFinite(num) &&
      num > 0
    ) {
      return num;
    }
    const prodVal = Number(this.productMinStockLevel());
    if (Number.isFinite(prodVal) && prodVal > 0) {
      return prodVal;
    }
    return this.defaultLowStockThreshold();
  });

  readonly isCustomLowStockThreshold = computed<boolean>(() => {
    const formVal = this.minStockFormValue();
    const num = Number(formVal);
    if (
      formVal !== null &&
      formVal !== undefined &&
      formVal !== '' &&
      Number.isFinite(num) &&
      num > 0
    ) {
      return true;
    }
    const prodVal = Number(this.productMinStockLevel());
    return Number.isFinite(prodVal) && prodVal > 0;
  });
  private readonly loginIndustries = toSignal(this.authFacade.userIndustries$, {
    initialValue: [] as string[],
  });
  private readonly storeIndustries = computed<string[]>(() => {
    const fromSettings = this.storeSettings()?.general?.industries;
    const fromLogin = this.loginIndustries();
    return (
      fromSettings ||
      (Array.isArray(fromLogin) ? fromLogin : null) ||
      ['retail']
    );
  });
  /**
   * `true` solo si la tienda tiene la industria `restaurant`. Gatea el tipo
   * "Plato preparado" y los toggles de la suite restaurante en el formulario.
   */
  readonly isRestaurant = computed(() =>
    this.storeIndustries().includes('restaurant'),
  );

  /**
   * QUI-432: productos que incluye el combo, editados dentro del formulario en
   * cualquier industria. Se guardan con el producto (`combo_items`).
   */
  readonly comboItems = signal<ComboItemRow[]>([]);
  /** Lo que se cargó del backend: en edición solo se reenvía si cambió. */
  private comboItemsSnapshot = '[]';
  /**
   * QUI-432: «Controlar inventario» antes de que el usuario marcara «combo»,
   * para devolverlo si lo desmarca. `null` = no hay nada que restaurar.
   */
  private trackInventoryBeforeCombo: boolean | null = null;
  /**
   * Dónde se produce: visible para productos producidos en lote en tiendas
   * con manufactura. Restaurante puro no lo ve (todo va a Cocina, como antes).
   */
  readonly showProductionSite = computed(() => {
    this.formUpdateTrigger();
    return productionSiteVisible(
      this.storeIndustries(),
      !!this.productForm?.get('is_batch_produced')?.value,
    );
  });
  /** Restaurante + manufactura: la industria no decide, el producto debe decirlo. */
  readonly productionSiteRequired = computed(() => {
    this.formUpdateTrigger();
    return productionSiteRequired(
      this.storeIndustries(),
      !!this.productForm?.get('is_batch_produced')?.value,
    );
  });
  /** Aviso "Elige dónde se produce" (obligatorio y vacío, también en productos existentes). */
  readonly productionSiteMissing = computed(() => {
    this.formUpdateTrigger();
    return productionSiteMissing(
      this.storeIndustries(),
      !!this.productForm?.get('is_batch_produced')?.value,
      this.productForm?.get('production_site')?.value,
    );
  });
  readonly productionSiteIsPlant = computed(() => {
    this.formUpdateTrigger();
    return this.productForm?.get('production_site')?.value === 'plant';
  });
  /** Fuera de Planta la planta concreta no aplica: se limpia. */
  onProductionSiteChange(): void {
    if (this.productForm.get('production_site')?.value !== 'plant') {
      this.productForm.get('production_plant_id')?.setValue(null);
    }
  }
  readonly productionSiteOptions = computed<SelectorOption[]>(() =>
    productionSiteOptions(this.storeIndustries()),
  );
  private readonly manufacturingPlants = inject(ManufacturingPlantsService);
  private readonly plantsLoaded = signal(false);
  readonly productionPlantOptions = signal<SelectorOption[]>([]);
  /** Carga las plantas una vez, solo cuando el selector de planta se muestra. */
  private readonly loadPlantsEffect = effect(() => {
    if (!this.productionSiteIsPlant() || untracked(this.plantsLoaded)) return;
    this.plantsLoaded.set(true);
    this.manufacturingPlants
      .list()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (plants) =>
          this.productionPlantOptions.set([
            { value: '', label: 'Planta principal' },
            ...plants.map((plant) => ({ value: plant.id, label: plant.name })),
          ]),
        error: () => this.productionPlantOptions.set([{ value: '', label: 'Planta principal' }]),
      });
  });
  /**
   * `true` solo si la tienda tiene la industria `service`. Gatea el tipo
   * "Servicio" en el selector, igual que `isRestaurant` gatea "Plato preparado".
   */
  readonly isServiceIndustry = computed(() =>
    this.storeIndustries().includes('service'),
  );
  /**
   * Fase 0: capability resolver reused from the auth facade. Identical
   * semantics to `isRestaurant` for now, but expressed through the single
   * `industriesSupportIngredients` helper so the gating can be extended
   * beyond `restaurant` in one place. Used for the ingredient capacity.
   */
  readonly storeSupportsIngredients = this.authFacade.storeSupportsIngredients;

  // ===== UoM catalog (Fase UoM) =====
  private readonly uomCatalog = toSignal(this.uomService.getCatalog(), {
    initialValue: { success: true, data: [] } as UomApiResponse<
      UnitOfMeasure[]
    >,
  });
  /** All active UoM rows. Cached at service level via shareReplay. */
  readonly uomOptions = computed<UnitOfMeasure[]>(
    () => this.uomCatalog()?.data ?? [],
  );
  /**
   * UoM dropdown for the "stock unit" (minimum unit you consume in). Depends on
   * the chosen PURCHASE unit: only units in the SAME dimension and of
   * EQUAL-OR-SMALLER size (factor_to_base <= purchase's) are valid, so capacity
   * = purchase/stock is always >= 1. Flow: pick the presentation you buy (L),
   * then the form lists the minimum units you can stock in (ml, L). Reads
   * `uomTick` (bumped on purchase change) to react. Empty until purchase is set.
   */
  readonly stockUomOptions = computed<SelectorOption[]>(() => {
    this.uomTick();
    const purchaseId = Number(this.productForm?.get('purchase_uom_id')?.value ?? 0);
    const purchase = this.uomOptions().find((u) => u.id === purchaseId);
    const pf = purchase ? Number(purchase.factor_to_base) : null;
    // Sin unidad de compra la lista queda abierta: un retail que vende cable
    // por metro define su unidad de stock sin comprar en otra. Con unidad de
    // compra elegida se mantiene el embudo del insumo (misma dimensión, nunca
    // más grande que lo que se compra).
    return this.uomOptions()
      .filter(
        (u) =>
          !purchase ||
          (u.dimension === purchase.dimension &&
            Number(u.factor_to_base) <= (pf as number)),
      )
      .map((u) => {
        const eligible = u.is_stock_eligible !== false;
        return {
          value: u.id,
          label: `${u.name} (${u.code})`,
          disabled: !eligible,
          description: eligible
            ? undefined
            : 'Su equivalencia no es exacta: sirve para comprar, no para contar stock',
        };
      });
  });

  /** Unidad de stock elegida, resuelta contra el catálogo. */
  readonly selectedStockUom = computed<UnitOfMeasure | null>(() => {
    this.uomTick();
    const id = Number(this.productForm?.get('stock_uom_id')?.value ?? 0);
    if (!id) return null;
    return this.uomOptions().find((u) => u.id === id) ?? null;
  });

  /**
   * QUI-978 — UoMs en las que se puede vender. Solo existen con unidad de
   * stock: misma dimensión, una sola principal (el precio se expresa en
   * ella). Por defecto la principal es la que ya corresponde a la escala del
   * precio (PR #1062 ronda 2); cambiarla reescala el precio, nunca lo deja en
   * la escala vieja. Marcadas sin principal (ninguna coincide con la escala)
   * es transitorio: el guardado exige elegirla (ronda 3, H1).
   */
  readonly saleUomIds = signal<number[]>([]);
  readonly principalSaleUomId = signal<number | null>(null);
  /**
   * Precio digitado antes de reescalar, por campo (PR #1062 ronda 4, punto 1):
   * el ida y vuelta kg → g → kg deriva de aquí y no del valor ya redondeado
   * a centavos. Se descarta al cambiar el stock (sus escalas son otras).
   */
  private priceAnchors: Record<
    'base_price' | 'sale_price' | 'cost_price',
    PriceAnchor | null
  > = {
    base_price: null,
    sale_price: null,
    cost_price: null,
  };

  /** Mismo ancla, por tarifa de cliente (`tier.id`), para `override_price`. */
  private tierPriceAnchors = new Map<number, PriceAnchor>();

  /** Aviso del diálogo de principal cuando hay tarifas de cliente con precio fijo. */
  private tierRescaleNotice(newPrincipalId: number): string {
    const n = countRescalableTierOverrides(this.priceTierRows());
    const converted =
      n === 0
        ? ''
        : n === 1
          ? ' También se convierte el precio fijo de 1 tarifa de cliente.'
          : ` También se convierten los precios fijos de ${n} tarifas de cliente.`;
    // PR #1062 ronda 6 (L2): las reglas de monto fijo por unidad sin precio
    // propio no se convierten; su monto pasa a contar por la nueva unidad.
    const fixed = countFixedPerUnitTierRules(this.priceTierRows());
    if (fixed === 0) return converted;
    const code = this.uomOptions().find(
      (u) => Number(u.id) === newPrincipalId,
    )?.code;
    const unit = code ? `cada ${code}` : 'la nueva unidad';
    return (
      converted +
      (fixed === 1
        ? ` Ojo: 1 tarifa de cliente con monto fijo por unidad no se convierte; su monto queda expresado por ${unit}.`
        : ` Ojo: ${fixed} tarifas de cliente con monto fijo por unidad no se convierten; su monto queda expresado por ${unit}.`)
    );
  }

  /**
   * PR #1062 error 1 — escala de precio que impone la principal
   * (`principal.factor / stock.factor`). El precio se expresa en la
   * principal: con stock en g y principal kg la escala es 1000, nunca el 1
   * por defecto (que cobraba el precio del kilo por cada gramo). `null` sin
   * principal o si no es un entero de stock (el backend la rechaza).
   */
  readonly principalPriceScale = computed<number | null>(() => {
    const stock = this.selectedStockUom();
    const principalId = this.principalSaleUomId();
    if (!stock || principalId == null) return null;
    const principal = this.uomOptions().find((u) => u.id === principalId);
    if (!principal) return null;
    return priceScaleFor(
      Number(principal.factor_to_base),
      Number(stock.factor_to_base),
    );
  });

  /**
   * UoM dropdown for the "purchase unit" (presentation you receive). Free
   * choice across all active units — it DRIVES the stock-unit options
   * (`stockUomOptions` filters by this selection). Old `is_base/!is_base` split
   * was wrong: `mg` (non-base) is smaller than base `g` → capacity 0, and
   * `unit` (base) was excluded so count ingredients had no option at all.
   */
  readonly purchaseUomOptions = computed<SelectorOption[]>(() =>
    this.uomOptions().map((u) => ({
      value: u.id,
      label: `${u.name} (${u.code})`,
    })),
  );
  /** Lookup dimension by UoM id (for the validator closure). */
  private uomDimensionById(id: number | null): string | null {
    if (!id) return null;
    return this.uomOptions().find((u) => u.id === id)?.dimension ?? null;
  }
  /** Convenience gate for the template: are we editing an ingredient? */
  readonly isIngredient = computed(() => {
    // Reactive-form values are not signals; depend on `formUpdateTrigger`
    // (bumped on every valueChanges) so toggling "Es insumo" re-opens the
    // UoM block. Without this dependency the computed froze at its first
    // value (false) and never reacted. See vendix-zoneless-signals.
    this.formUpdateTrigger();
    return !!this.productForm?.get('is_ingredient')?.value;
  });
  /**
   * Mirror of `isIngredient` for `is_sellable`. Defaults to true at form
   * load; during edit the value comes from the persisted product. Used to
   * drive the soft-exclusivity rule and the "pure ingredient" gate.
   */
  readonly isSellable = computed(() => {
    this.formUpdateTrigger();
    const v = this.productForm?.get('is_sellable')?.value;
    return v === undefined || v === null ? true : !!v;
  });
  /**
   * "Insumo puro": `is_ingredient` true AND `is_sellable` false. When this
   * holds we hide every retail-sale construct (base_price, sale_price,
   * multi-tier, e-commerce flag, featured, POS override, online link,
   * promotions) and force the persisted payload to neutral values so the
   * backend never receives contradictory state.
   *
   * Fase 1 of the insumos-vs-retail consolidation plan.
   */
  readonly isPureIngredient = computed(
    () =>
      (this.isIngredient() && !this.isSellable()) || this.isNonSaleNature(),
  );

  /**
   * Naturaleza de uso (Venta · Insumo · Uso interno). Insumo y Uso interno
   * reutilizan el modo "insumo puro" de arriba: se ocultan precio de venta,
   * ofertas, tarifas y publicación en canales en vez de dejarlos en cero.
   */
  readonly usageNature = computed<ProductUsageNature>(() => {
    this.formUpdateTrigger();
    return (this.productForm?.get('usage_nature')?.value ?? 'sale') as ProductUsageNature;
  });
  readonly isNonSaleNature = computed(() => this.usageNature() !== 'sale');
  readonly usageNatureHelp = computed(() => USAGE_NATURE_HELP[this.usageNature()]);
  /** Badge de la ficha: siempre visible para no confundir naturalezas. */
  readonly usageNatureLabel = computed(() => USAGE_NATURE_LABELS[this.usageNature()]);
  readonly usageNatureBadgeColor = computed<'green' | 'yellow' | 'gray'>(() => {
    const nature = this.usageNature();
    return nature === 'supply' ? 'yellow' : nature === 'internal_use' ? 'gray' : 'green';
  });
  readonly usageNatureOptions = USAGE_NATURE_ORDER.map((value) => ({
    value,
    label: USAGE_NATURE_LABELS[value],
  }));

  /**
   * Alinea los flags heredados con la naturaleza elegida (el backend aplica
   * la misma regla): Insumo ⇒ ingrediente y no vendible; Uso interno ⇒ ni
   * ingrediente ni vendible; volver a Venta ⇒ vendible.
   */
  onUsageNatureChange(value: string): void {
    const nature = value as ProductUsageNature;
    const patch =
      nature === 'supply'
        ? { is_ingredient: true, is_sellable: false, is_combo: false, product_type: 'physical' }
        : nature === 'internal_use'
          ? { is_ingredient: false, is_sellable: false, is_combo: false }
          : { is_ingredient: false, is_sellable: true };
    this.lastIngredientFlag = patch.is_ingredient;
    this.lastSellableFlag = patch.is_sellable;
    this.productForm.patchValue(patch, { emitEvent: false });
    if (!patch.is_ingredient) this.resetUomControls();
    this.formUpdateTrigger.update((v) => v + 1);
  }


  /**
   * Bumped whenever a UoM dropdown changes so `unitCapacity` recomputes.
   * (Reactive form values are not signals; this gives the computed a signal
   * dependency for user-driven changes. On edit-load the catalog signal
   * resolving already triggers a recompute.)
   */
  readonly uomTick = signal(0);

  /**
   * Modelo B: derived "volume per unit" (capacity of one sealed container),
   * e.g. 1 L bought, ml stock → "1000 ml". Mirrors the backend
   * `derivePurchaseToStockFactor` (round(purchase.factor / stock.factor)) so
   * the product detail shows the same capacity the engine uses. Null unless
   * both UoMs are set and share a dimension.
   */
  readonly unitCapacity = computed<{
    value: number;
    unit: string;
    purchaseUnit: string;
  } | null>(() => {
    this.uomTick();
    const opts = this.uomOptions();
    const stockId = Number(this.productForm?.get('stock_uom_id')?.value ?? 0);
    const purchaseId = Number(this.productForm?.get('purchase_uom_id')?.value ?? 0);
    if (!stockId || !purchaseId) return null;
    const stock = opts.find((u) => u.id === stockId);
    const purchase = opts.find((u) => u.id === purchaseId);
    if (!stock || !purchase || stock.dimension !== purchase.dimension) return null;
    const sf = Number(stock.factor_to_base);
    const pf = Number(purchase.factor_to_base);
    if (!Number.isFinite(sf) || !Number.isFinite(pf) || sf <= 0 || pf <= 0) {
      return null;
    }
    return {
      value: Math.round(pf / sf),
      unit: stock.code,
      purchaseUnit: purchase.code,
    };
  });

  /** Re-run validator + recompute capacity when the stock dropdown changes. */
  onStockUomChange(): void {
    this.uomTick.update((t) => t + 1);
    // La escala del precio se expresa en la unidad de stock: cambiar de
    // milímetros a metros dejaría un "por 1.000" que ya no significa un metro.
    // Se vuelve a 1 y el usuario elige de nuevo, en vez de arrastrar un número
    // que mentiría en la vitrina.
    const scaleCtrl = this.productForm.get('price_unit_quantity');
    if (scaleCtrl && Number(scaleCtrl.value ?? 1) !== 1) {
      scaleCtrl.setValue(1);
    }
    // QUI-978 — en retail el selector de compra solo existe con stock: si se
    // vacía el stock (vuelve a pieza), la compra no puede quedarse flotando
    // oculta. En insumo ambos selectores siempre están visibles y se respeta
    // lo que el usuario dejó.
    if (
      this.productForm.get('stock_uom_id')?.value == null &&
      !this.isIngredient()
    ) {
      this.productForm.get('purchase_uom_id')?.setValue(null);
    }
    this.productForm.updateValueAndValidity();
  }

  // ===== Handlers de la sección "Unidad de venta" =====

  private saleUnitById(id: number | null): UnitOfMeasure | null {
    return id == null
      ? null
      : (this.uomOptions().find((u) => Number(u.id) === Number(id)) ?? null);
  }

  /**
   * Fija `pricing_type`, `stock_uom_id`, `purchase_uom_id` y
   * `price_unit_quantity` desde el payload de la sección, y refleja
   * `sale_uoms` en las señales que ya lee el resto del editor.
   */
  onSaleUnitCommitted(payload: SaleUnitPayload): void {
    this.productForm.patchValue(
      {
        pricing_type: payload.pricing_type,
        stock_uom_id: payload.stock_uom_id,
        purchase_uom_id: payload.purchase_uom_id,
        price_unit_quantity: payload.price_unit_quantity,
      },
      { emitEvent: false },
    );
    this.saleUomIds.set(payload.sale_uoms.map((row) => row.uom_id));
    this.principalSaleUomId.set(
      payload.sale_uoms.find((row) => row.is_principal)?.uom_id ?? null,
    );
    this.uomTick.update((t) => t + 1);
    this.formUpdateTrigger.update((t) => t + 1);
    this.productForm.updateValueAndValidity();
  }

  /** "$24.000 por 1 kg" → "$12.000 por 1 lb", o `null` si el precio no cambia. */
  private describeUnitRescale(
    from: UnitOfMeasure | null,
    to: UnitOfMeasure | null,
  ): { before: string; after: string } | null {
    if (!from || !to || from.dimension !== to.dimension) return null;
    const price = Number(this.productForm.get('base_price')?.value ?? 0);
    const fromScale = Number(from.factor_to_base);
    const toScale = Number(to.factor_to_base);
    if (!(price > 0) || fromScale === toScale) return null;
    const next = rescalePriceAnchored(
      price,
      fromScale,
      toScale,
      this.priceAnchors.base_price,
    );
    const money = (v: number) => this.currencyService.format(v);
    return {
      before: `${money(price)} por 1 ${from.code}`,
      after: `${money(next.value)} por 1 ${to.code}`,
    };
  }

  /**
   * Lleva los precios (base, oferta y tarifas fijas) y el costo a la nueva
   * unidad principal. El costo se muestra por principal: reescalarlo mantiene
   * intacto el costo por unidad de inventario que se guarda.
   */
  private rescalePricesToUnit(from: UnitOfMeasure, to: UnitOfMeasure): void {
    const fromScale = Number(from.factor_to_base);
    const toScale = Number(to.factor_to_base);
    if (from.dimension !== to.dimension || fromScale === toScale) return;
    for (const field of ['base_price', 'sale_price', 'cost_price'] as const) {
      const ctrl = this.productForm.get(field);
      const value = Number(ctrl?.value ?? 0);
      if (!ctrl || !(value > 0)) continue;
      const next = rescalePriceAnchored(
        value,
        fromScale,
        toScale,
        this.priceAnchors[field],
      );
      this.priceAnchors[field] = next.anchor;
      ctrl.setValue(next.value);
    }
    const tiers = rescaleTierOverrides(
      this.priceTierRows(),
      fromScale,
      toScale,
      this.tierPriceAnchors,
    );
    this.tierPriceAnchors = tiers.anchors;
    if (tiers.changed > 0) this.priceTierRows.set(tiers.rows);
    this.recalculateMarginFromBasePrice(this.productForm);
    this.formUpdateTrigger.update((t) => t + 1);
  }

  /** Cambio de la unidad principal (S2): confirma la conversión del precio antes de aplicarla. */
  readonly confirmSaleUnitChange: PrincipalChangeGuard = async (current, next) => {
    const from = current === PIECE ? null : this.saleUnitById(current);
    const to = next === PIECE ? null : this.saleUnitById(next);
    const change = this.describeUnitRescale(from, to);
    if (!change || !to) return true;
    return this.dialogService.confirm({
      title: 'Cambiar la unidad de venta',
      message:
        `El precio se expresa en la unidad de venta. ` +
        `Antes: ${change.before}. Después: ${change.after}.` +
        this.tierRescaleNotice(to.id),
      confirmText: 'Cambiar y convertir el precio',
      cancelText: 'Cancelar',
      confirmVariant: 'primary',
    });
  };

  /** La sección ya cambió la principal: lleva precios y tarifas a la nueva unidad. */
  onSaleUnitPrincipalChanged(change: PrincipalChange): void {
    const from =
      change.from === PIECE ? null : this.saleUnitById(change.from);
    const to = change.to === PIECE ? null : this.saleUnitById(change.to);
    if (from && to) this.rescalePricesToUnit(from, to);
  }

  /** Carga la sección desde un producto guardado, sin reescribir nada (S6). */
  private hydrateSaleUnit(source: SaleUnitProductLike): void {
    this.saleUnitState.set(saleUnitFromProduct(source, this.uomOptions()));
    this.saleUnitTouched.set(false);
    this.priceAnchors = { base_price: null, sale_price: null, cost_price: null };
    this.tierPriceAnchors = new Map();
  }

  /** Vuelve la sección a "Pieza" (el producto deja de usar unidades de venta). */
  private resetSaleUnit(): void {
    this.saleUnitState.set(emptySaleUnitState());
    this.saleUnitTouched.set(false);
    this.saleUnitOriginal = null;
  }

  /**
   * S9 — el backend pide confirmar la conversión de existencias al cambiar la
   * unidad de inventario. Se explica en lenguaje claro y, si se acepta, se
   * reenvía el mismo guardado con `stock_uom_conversion: 'convert'`.
   */
  private async confirmStockConversion(details: unknown): Promise<void> {
    const d = (details ?? {}) as Record<string, unknown>;
    const n = (key: string): number => Number(d[key] ?? 0) || 0;
    const items: string[] = [];
    const push = (count: number, one: string, many: string) => {
      if (count > 0) items.push(`${count} ${count === 1 ? one : many}`);
    };
    push(n('stock_levels'), 'existencia', 'existencias');
    push(n('cost_layers'), 'capa de costo', 'capas de costo');
    push(n('batches'), 'lote', 'lotes');
    push(n('recipe_items'), 'ingrediente de receta', 'ingredientes de receta');
    const from = String(d['from_uom_code'] ?? '');
    const to = String(d['to_uom_code'] ?? '');
    const have = items.length ? ` (${items.join(', ')})` : '';
    const fromUom = this.uomOptions().find((u) => u.code === from);
    const toUom = this.uomOptions().find((u) => u.code === to);
    const ratio =
      fromUom && toUom && fromUom.dimension === toUom.dimension
        ? Number(fromUom.factor_to_base) / Number(toUom.factor_to_base)
        : null;
    const times =
      ratio != null && Number.isFinite(ratio)
        ? ` (×${Number(ratio.toFixed(6)).toLocaleString('es-CO')})`
        : '';
    const confirmed = await this.dialogService.confirm({
      title: 'Convertir existencias',
      message:
        `Este producto ya tiene inventario contado en ${from}${have}. ` +
        `Al guardar se convertirá a ${to}${times} sin perder ni crear unidades.`,
      confirmText: 'Convertir existencias',
      cancelText: 'Cancelar',
      confirmVariant: 'primary',
    });
    if (confirmed) this.onSubmit('convert');
  }

  /** La escala del precio cambió: refresca la frase que la describe. */
  onPriceUnitQuantityChange(): void {
    this.formUpdateTrigger.update((t) => t + 1);
  }

  /**
   * Purchase drives the stock options, so when it changes, clear the stock unit
   * if it's no longer valid (different dimension or larger than the new
   * purchase unit). Prevents a stale invalid combo (e.g. stock=g + purchase=L).
   */
  onPurchaseUomChange(): void {
    this.uomTick.update((t) => t + 1);
    const stockCtrl = this.productForm.get('stock_uom_id');
    const stock = this.uomOptions().find(
      (u) => u.id === Number(stockCtrl?.value ?? 0),
    );
    const purchase = this.uomOptions().find(
      (u) => u.id === Number(this.productForm.get('purchase_uom_id')?.value ?? 0),
    );
    if (
      stock &&
      purchase &&
      (stock.dimension !== purchase.dimension ||
        Number(stock.factor_to_base) > Number(purchase.factor_to_base))
    ) {
      stockCtrl?.setValue(null);
    }
    this.productForm.updateValueAndValidity();
  }

  // Data Collection Templates (for consultation configuration)
  dataCollectionTemplates = signal<{
    id: number;
    name: string;
    productIds: number[];
  }[]>([]);

  readonly templateSelectorOptions = computed<SelectorOption[]>(() =>
    this.dataCollectionTemplates().map((t) => ({
      value: t.id,
      label: t.name,
    })),
  );

  creatingDefaultTemplate = signal(false);

  // Provider assignment (for services with requires_booking)
  assignedProviders = signal<ServiceProvider[]>([]);
  allProviders = signal<ServiceProvider[]>([]);
  loadingProviders = signal(false);

  readonly assignedProviderIds = computed<number[]>(() =>
    this.assignedProviders().map((p) => p.id),
  );

  // Only active providers can be picked; assigned ones that were deactivated
  // stay listed (marked "Inactivo") so they can be removed.
  readonly providerSelectorOptions = computed<MultiSelectorOption[]>(() =>
    buildServiceProviderOptions(this.allProviders(), this.assignedProviders()),
  );

  // Promotions
  promotionOptions = signal<MultiSelectorOption[]>([]);
  productPromotionIds = signal<number[]>([]);

  // Image loading state for feedback visual (signals — reactive bajo Zoneless)
  readonly isLoadingImages = signal(false);
  readonly loadingProgress = signal(0);

  // Reactividad: requires_booking como signal derivado del form para disparar effects
  readonly requiresBookingSig = signal(false);

  productForm: FormGroup = this.createForm();

  /** Valor del control `min_stock_level` como señal (los computed no ven FormControl). */
  private readonly minStockFormValue = toSignal(
    this.productForm.get('min_stock_level')!.valueChanges.pipe(
      startWith(this.productForm.get('min_stock_level')!.value),
    ),
    { initialValue: this.productForm.get('min_stock_level')!.value },
  );

  /** `pricing_type` como señal (los computed no ven FormControl). */
  private readonly pricingTypeValue = toSignal(
    this.productForm.get('pricing_type')!.valueChanges.pipe(
      startWith(this.productForm.get('pricing_type')!.value),
    ),
    { initialValue: this.productForm.get('pricing_type')!.value },
  );

  // ===== Sección "Unidad de venta" (S2-S7, S9, S10, S12, D1-D3) =====
  /** Estado de la sección (lo edita `app-sale-unit-section`, dos vías). */
  readonly saleUnitState = signal<SaleUnitFormState>(emptySaleUnitState());
  /** El dueño tocó la sección: solo entonces se reescriben las unidades (D3). */
  readonly saleUnitTouched = signal(false);
  private saleUnitOriginal: SaleUnitProductLike | null = null;
  /** Producto por hidratar cuando llegue el catálogo de unidades. */
  private readonly saleUnitSource = signal<SaleUnitProductLike | null>(null);

  readonly saleUnitChoice = computed<SaleUnitPrincipal>(
    () => this.saleUnitState().principalUomId,
  );

  /** Violaciones visibles: un producto legado sin tocar no se juzga (S6). */
  readonly saleUnitViolations = computed(() =>
    !this.saleUnitTouched() && this.saleUnitState().legacy
      ? []
      : saleUnitViolations(this.saleUnitState(), this.uomOptions()),
  );

  /** Código de la unidad principal (rótulos de precio); `null` en pieza. */
  readonly saleUnitPrincipalCode = computed<string | null>(() => {
    const id = this.saleUnitChoice();
    if (id === PIECE) return null;
    return this.uomOptions().find((u) => u.id === id)?.code ?? null;
  });

  /** Precio base como señal (los computed no ven FormControl). */
  private readonly basePriceValue = toSignal(
    this.productForm.get('base_price')!.valueChanges.pipe(
      startWith(this.productForm.get('base_price')!.value),
    ),
    { initialValue: this.productForm.get('base_price')!.value },
  );

  readonly saleUnitPrice = computed(() => Number(this.basePriceValue() ?? 0));

  // ===== QUI-1090 · configuración del servicio por bloques =====
  /** Service fields the blocks read, as a signal (ReactiveForms values are not signals). */
  private readonly serviceCfg = toSignal(
    this.productForm.valueChanges.pipe(
      startWith(null),
      map(() => this.readServiceCfg()),
    ),
    { initialValue: this.readServiceCfg() },
  );

  private readServiceCfg() {
    const v = this.productForm.getRawValue();
    return {
      amount: v.service_duration_minutes as unknown,
      unit: (v.service_duration_unit as string | null) ?? 'minute',
      pricingType: (v.service_pricing_type as string | null) ?? null,
      modality: (v.service_modality as string | null) ?? null,
      requiresBooking: !!v.requires_booking,
      requiresStation: !!v.requires_station,
      bookingMode: (v.booking_mode as string | null) ?? null,
      basePrice: v.base_price as unknown,
      planDays: v.plan_duration_days as unknown,
      arrival: (v.service_arrival_time as string | null) ?? null,
      dirty: this.productForm.dirty,
    };
  }

  /** Pricing type of the service as saved (F6); null while creating. */
  readonly savedServicePricingType = signal<string | null>(null);
  /** Arrival time stored on the loaded service: a cleared value must still be sent. */
  private loadedArrivalTime: string | null = null;
  readonly serviceDurationMinutesValue = computed(() =>
    serviceDurationMinutes(this.serviceCfg().amount, this.serviceCfg().unit),
  );
  readonly serviceHoursValue = computed(() => serviceHours(this.serviceDurationMinutesValue()));
  readonly isPerHourService = computed(() => this.serviceCfg().pricingType === 'per_hour');
  readonly isPerSessionService = computed(() => this.serviceCfg().pricingType === 'per_session');
  readonly isPackagePricing = computed(() => this.serviceCfg().pricingType === 'package');
  readonly isDayLongServiceForm = computed(() =>
    isDayLongService(this.serviceDurationMinutesValue(), this.serviceCfg().unit),
  );
  /**
   * Days of the package (S3 `planDaysOf`): derived from a duration in days; the stored days only
   * count in the legacy case without any duration. Null for a package shorter than one day.
   */
  readonly packageDays = computed(() =>
    this.isPackagePricing()
      ? planDaysOf({
          service_pricing_type: 'package',
          service_duration_minutes: this.serviceDurationMinutesValue(),
          service_duration_unit: this.serviceCfg().unit,
          plan_duration_days: this.serviceCfg().planDays as number | string | null,
        })
      : null,
  );
  /** Package of one or more days: has nights and a return date. */
  readonly isMultiDayPackage = computed(() => (this.packageDays() ?? 0) >= 1);
  /** Package shorter than one day (hours or minutes): booked by time slot. */
  readonly isHourlyPackage = computed(
    () => this.isPackagePricing() && !this.isMultiDayPackage() && this.serviceDurationMinutesValue() != null,
  );
  /** Form says «Paquete» but the saved service is another type (F6). */
  readonly packageUnsaved = computed(
    () => this.isEditMode() && isPackageUnsaved(this.serviceCfg().pricingType, this.savedServicePricingType()),
  );
  readonly serviceHasUnsavedChanges = computed(() => this.serviceCfg().dirty);
  /** QUI-1162: a service that is not bookable hides every agenda option (values are kept). */
  readonly serviceAgenda = computed(() =>
    serviceAgendaVisibility({
      requiresBooking: this.serviceCfg().requiresBooking,
      pricingType: this.serviceCfg().pricingType,
      requiresStation: this.serviceCfg().requiresStation,
    }),
  );
  readonly pricingEffectText = computed(() => pricingTypeEffect(this.serviceCfg().pricingType));
  readonly basePriceNumber = computed(() => this.numOrNull(this.serviceCfg().basePrice));

  /** Total typed by the user, kept while price and hours are the ones it produced (no valueChanges loop). */
  private readonly perHourTotalDraft = signal<{ total: number | null; price: number | null; hours: number | null } | null>(null);
  readonly perHourTotalValue = computed(() => {
    const price = this.basePriceNumber();
    const hours = this.serviceHoursValue();
    const draft = this.perHourTotalDraft();
    if (draft && draft.price === price && draft.hours === hours) return draft.total;
    return perHourTotal(price, hours);
  });
  /** Hours shown next to the total; day units are a 24 h reference. */
  readonly serviceHoursLabel = computed(() => {
    const hours = this.serviceHoursValue();
    if (!hours) return '';
    const shown = Number.isInteger(hours) ? `${hours}` : hours.toFixed(2);
    if (this.serviceCfg().unit === 'day') {
      const days = Number(this.serviceCfg().amount);
      return `${shown} h (${days} ${days === 1 ? 'día' : 'días'} × 24 h, referencia)`;
    }
    return `${shown} h`;
  });

  readonly serviceTypeSummary = computed(() => {
    const c = this.serviceCfg();
    const modality = this.serviceModalityOptions.find((o) => o.value === c.modality)?.label ?? 'Sin modalidad';
    const booking = !c.requiresBooking
      ? 'Sin reserva previa'
      : c.bookingMode === 'free_booking'
        ? 'Reserva libre'
        : c.bookingMode === 'hybrid'
          ? 'Reserva híbrida'
          : c.bookingMode === 'provider_required'
          ? 'Reserva con profesional'
          : 'Elige el modo de reserva';
    return `Servicio · ${modality} · ${booking}`;
  });
  readonly serviceDurationSummary = computed(() => {
    const c = this.serviceCfg();
    if (!this.serviceDurationMinutesValue()) return 'Sin duración definida';
    const unit = this.serviceDurationUnitOptions.find((o) => o.value === c.unit)?.label.toLowerCase() ?? 'minutos';
    let text = `${c.amount} ${unit}`;
    if (this.isDayLongServiceForm()) text += c.arrival ? ` · llegada ${c.arrival}` : ' · sin hora de llegada';
    return text;
  });
  readonly servicePricingSummary = computed(() => {
    const c = this.serviceCfg();
    const label = this.servicePricingTypeOptions.find((o) => o.value === c.pricingType)?.label;
    if (!label) return 'Sin tipo de cobro';
    if (c.pricingType === 'per_hour' && this.serviceHoursLabel()) return `${label} · ${this.serviceHoursLabel()}`;
    return label;
  });

  /** QUI-1122: inline error of a variant duration (empty = «Igual al servicio»). */
  readonly variantDurationError = variantDurationError;

  /** F2: editing the total recalculates the price per hour (total ÷ hours, 2 decimals). */
  onPerHourTotalChange(value: unknown): void {
    const hours = this.serviceHoursValue();
    const total = this.numOrNull(value);
    const price = perHourPriceFromTotal(total, hours);
    this.perHourTotalDraft.set({ total, price, hours });
    if (price == null) return;
    const ctrl = this.productForm.get('base_price');
    if (!ctrl || this.numOrNull(ctrl.value) === price) return;
    ctrl.markAsDirty();
    ctrl.setValue(price);
  }

  /** F6: «Guardar servicio» only takes the user to the save button; it never saves by itself. */
  onServicePlanSaveRequested(): void {
    window.scrollTo({ top: 0, behavior: 'smooth' });
    // P3: the header action is found by its id (`save`), not by its label («Guardar»/«Crear»).
    const saveButton = document.querySelector<HTMLButtonElement>(
      'app-sticky-header [data-action-id="save"] button',
    );
    saveButton?.focus({ preventScroll: true });
  }

  /** Resumen de una línea (S4, S7): misma frase en la sección y el lateral. */
  readonly saleUnitSummary = computed(() =>
    saleUnitSummaryText(
      this.saleUnitState(),
      Number(this.basePriceValue() ?? 0),
      this.uomOptions(),
      (v) => this.currencyService.format(v),
    ),
  );

  /** Pieza o sin catálogo: no hay unidades que configurar. */
  readonly saleUnitIsPiece = computed(() => this.saleUnitChoice() === PIECE);

  /**
   * S12 — con principal de masa se oculta «Código de barras» y se ofrece
   * «Código de balanza». Un legado sin tocar y de `pricing_type` distinto de
   * peso no cambia: su `scale_code` no viajaría (solo viaja con peso).
   */
  readonly showScaleCode = computed<boolean>(() => {
    const raw = this.pricingTypeValue();
    const pricing = typeof raw === 'object' && raw ? raw.value : raw;
    const effectiveWeight =
      this.saleUnitTouched() || !this.saleUnitState().legacy
        ? isMassPrincipal(this.saleUnitState(), this.uomOptions())
        : pricing === 'weight';
    return effectiveWeight && !this.isPureIngredient();
  });

  /** Variables de balanza activas en Ajustes → POS. */
  readonly variableBarcodesEnabled = computed<boolean>(
    () =>
      this.storeSettings()?.pos?.barcode_scanner?.variable_barcodes?.enabled ===
      true,
  );

  /** `min_stock_level` del producto cargado/guardado, espejo en señal de `product`. */
  private readonly productMinStockLevel = signal<number | null>(null);

  /**
   * Cuenta PUC del producto, leída como señal.
   *
   * Un `computed()` NO reacciona a un `FormControl` — se evaluaría una sola vez
   * con el valor inicial y el aviso "hereda del producto" de cada variante
   * quedaría congelado en el código viejo. El puente correcto es `toSignal`
   * sobre `valueChanges`.
   */
  readonly productAccountCode = toSignal(
    this.productForm.get('account_code')!.valueChanges.pipe(
      startWith(this.productForm.get('account_code')!.value),
      map((code: string | null) => (code ? String(code) : null)),
    ),
    { initialValue: null as string | null },
  );

  /**
   * Bloque de cuentas por variante, plegado por defecto: la precedencia por
   * variante es la excepción, no la norma.
   */
  readonly isVariantAccountingOpen = signal(false);

  isSubmitting = signal(false);
  /**
   * Formulario de recepción (plantilla de Recolección de datos) vinculado al
   * servicio. 0 = "Sin formulario". El vínculo se guarda aparte del producto
   * (PUT /store/data-collection/templates/product/:id) y solo si cambió.
   */
  readonly intakeTemplateId = signal<number>(0);
  private readonly originalIntakeTemplateId = signal<number>(0);
  readonly intakeTemplateSelectorOptions = computed<SelectorOption[]>(() => [
    { value: 0, label: 'Sin formulario' },
    ...this.templateSelectorOptions(),
  ]);
  // Modal de "requisitos para guardar": consolida en un solo lugar todo lo que
  // impide guardar (errores de form + reglas de variantes + reservas), en vez
  // de disparar toasts sueltos y bloquear el botón.
  isRequirementsModalOpen = signal(false);
  saveRequirements = signal<SaveRequirement[]>([]);
  isGeneratingDescription = signal(false);
  aiDescriptionUsesLeft = signal(3);
  aiDescriptionLimitReached = computed(() => this.aiDescriptionUsesLeft() <= 0);
  isEditMode = signal(false);
  /**
   * Slug que el producto tenía en la base al cargarlo, ya normalizado — o sea
   * exactamente lo que `loadProduct()` pone en el control.
   *
   * Existe para poder distinguir "el operador editó el slug" de "el slug lo
   * normalizamos nosotros al cargar". Sin esa distinción, guardar cualquier
   * otro campo de un producto viejo le reescribe el slug y le cambia la URL
   * pública — ver `resolveSlugForSubmit()`.
   */
  private loadedSlugNormalized: string | null = null;
  /**
   * En modo edición, false hasta que `loadProduct` patchea el form. El template
   * no renderiza el formulario hasta entonces para evitar el flash de secciones
   * dependientes del tipo (insumo): sin esto se ve un instante todo el UI de
   * producto y luego se oculta al llegar `is_ingredient=true`. Una sola vez:
   * no se resetea en recargas post-guardado (el form ya está montado).
   */
  readonly productLoaded = signal(false);
  productId: number | null = null;
  product: Product | null = null;
  /**
   * Hotelería (R5): tipo de habitación dueño de esta noche "Noche – {tipo}".
   * Su nombre, tipo y estado se gestionan desde Hotelería → Habitaciones.
   */
  readonly lodgingUnitType = signal<{ id: number; name: string } | null>(null);
  /** QUI-1413: the service of a station is read-only here. */
  readonly bookingStations = signal<Array<{ id: number; name: string }>>([]);
  readonly bookingStationNames = computed(() => this.bookingStations().map((station) => station.name).join(', '));
  readonly onlinePurchaseProduct = signal<Product | null>(null);
  readonly isGeneratingOnlinePurchaseLink = signal(false);
  /**
   * QUI-1007 — Producto tal como llegó del servidor: fuente del costo que se
   * muestra en la ficha del insumo. Se lee lo PERSISTIDO y no el formulario,
   * porque el costo se guardó por la unidad de stock con la que llegó, y
   * cambiar la unidad en pantalla no lo convierte.
   */
  private readonly loadedCostSource = signal<Product | null>(null);

  /**
   * QUI-1007 — Costo registrado del insumo, en modo lectura. La sección
   * «Precios y Rentabilidad» se oculta en insumos (no se venden) y con ella se
   * escondía su costo. `null` = no se muestra: creación, o respuesta sin
   * `cost_price` (el backend se lo quita a quien no debe ver dinero, ADR-10).
   * `perUnit` null = el insumo aún no tiene costo registrado.
   */
  readonly ingredientCost = computed<{
    perUnit: string | null;
    purchaseEquivalent: string | null;
  } | null>(() => {
    const product = this.loadedCostSource();
    if (!product || !carriesCost(product)) return null;
    const opts = this.uomOptions();
    const stockUom = opts.find((u) => u.id === Number(product.stock_uom_id ?? 0));
    const purchaseUom = opts.find(
      (u) => u.id === Number(product.purchase_uom_id ?? 0),
    );
    const cost = resolveUnitCost({
      cost_price: product.cost_price,
      price_unit_quantity: product.price_unit_quantity,
      stock_uom: stockUom ? { code: stockUom.code } : null,
      sale_uoms: product.sale_uoms,
    });
    if (!cost) return { perUnit: null, purchaseEquivalent: null };

    const format = (amount: number, decimals?: number) =>
      this.currencyService.format(amount, decimals);
    let purchaseEquivalent: string | null = null;
    if (
      stockUom &&
      purchaseUom &&
      purchaseUom.id !== stockUom.id &&
      purchaseUom.dimension === stockUom.dimension
    ) {
      const perPurchase = costPerPurchaseUnit(
        Number(product.cost_price),
        Number(purchaseUom.factor_to_base) / Number(stockUom.factor_to_base),
      );
      if (perPurchase !== null) {
        purchaseEquivalent = formatUnitCost(
          { amount: perPurchase, unit: purchaseUom.code },
          format,
        );
      }
    }
    return { perUnit: formatUnitCost(cost, format), purchaseEquivalent };
  });
  readonly hasOnlinePurchaseLink = computed(() => {
    const product = this.onlinePurchaseProduct();
    return !!(product?.online_purchase_url && product?.online_purchase_qr_code);
  });
  readonly onlinePurchaseUrl = computed(
    () => this.onlinePurchaseProduct()?.online_purchase_url || '',
  );
  readonly onlinePurchaseQrCode = computed(
    () => this.onlinePurchaseProduct()?.online_purchase_qr_code || '',
  );
  readonly onlinePurchaseReady = computed(
    () => this.onlinePurchaseProduct()?.online_purchase_ready !== false,
  );
  readonly onlinePurchaseMessage = computed(
    () =>
      this.onlinePurchaseProduct()?.online_purchase_status_message ||
      'Genera el link y QR de compra online para este producto.',
  );

  imageUrls: string[] = [];
  imageIds: (number | null)[] = []; // Parallel array: DB image ID (null for new/unsaved images)
  /** Paralelo a `imageUrls`: fotos que reemplazó cada una, la más reciente primero. */
  private replacedImages: (string[] | undefined)[] = [];
  /** Fotos que «Reintentar» puso en este producto con el editor abierto. */
  private readonly attachedPhotos: AttachedPhoto[] = [];
  activeImageIndex = 0;
  mainImageIndex = 0;
  readonly imageListVersion = signal(0);
  readonly imagesTouched = signal(false);
  isStockDetailsOpen = false;
  private readonly reservationsPanel = viewChild(ProductReservationsComponent);
  /** QUI-1131: plantilla de correo al comprar; en creación se guarda con el id nuevo. */
  private readonly templateAssignment = viewChild(TemplateAssignmentComponent);
  /** QUI-575 (12C) — the panel's «Liberar todas» is running. */
  readonly isReleasingReservations = computed(
    () => this.reservationsPanel()?.releasingAll() ?? false,
  );
  /** QUI-575 (12C) — sale reservations left to release from the product. */
  readonly releasableSaleReservations = computed(
    () => this.reservationsPanel()?.releasable().count ?? 0,
  );
  /** QUI-575 — the reservations detail failed to load (its real error). */
  readonly reservationsLoadError = computed(
    () => this.reservationsPanel()?.loadError() ?? null,
  );
  /**
   * «Liberar»/«Limpiar» stay enabled when the detail failed to load: the
   * click retries the load instead of claiming there is nothing to release.
   */
  readonly canReleaseReservations = computed(
    () =>
      !this.isReleasingReservations() &&
      (this.reservationsLoadError() !== null ||
        this.releasableSaleReservations() > 0),
  );
  readonly releaseReservationsTitle = computed(() => {
    const loadError = this.reservationsLoadError();
    if (loadError !== null) {
      return `No se pudo cargar el detalle de reservas: ${loadError}. Toca para reintentar.`;
    }
    if (!(this.reservationsPanel()?.loaded() ?? false)) {
      return 'Cargando el detalle de reservas…';
    }
    return this.releasableSaleReservations() === 0
      ? 'No hay reservas de ventas para liberar: las de separados, transferencias y remisiones no se liberan desde el producto'
      : 'Libera solo las reservas de ventas';
  });
  /** QUI-575 — read-model reserved total (null until loaded or on error). */
  readonly reservationsReadTotal = signal<number | null>(null);
  categoryOptions: MultiSelectorOption[] = [];
  brandOptions: SelectorOption[] = [];
  // F4 — Gate "no responsable de IVA". Fuente cruda de categorías (para
  // getters de precio) + estado de bloqueo del comercio.
  readonly taxCategoriesSig = signal<TaxCategory[]>([]);
  readonly isVatBlocked = this.authFacade.isVatBlocked;
  /**
   * Set de ids de categorías cuyo `tax_type === 'iva'`. Solo el IVA se bloquea;
   * INC/ICA/retenciones quedan permitidos.
   */
  private readonly ivaTaxCategoryIdSet = computed(
    () =>
      new Set(
        this.taxCategoriesSig()
          .filter((c) => (c.tax_type ?? '').toLowerCase() === 'iva')
          .map((c) => c.id),
      ),
  );
  /**
   * Opciones del multi-selector de impuestos. Cuando el comercio NO es
   * responsable de IVA, las opciones IVA se muestran con candado y
   * `disabled: true` (el multi-selector no las deja seleccionar).
   */
  readonly taxCategoryOptions = computed<MultiSelectorOption[]>(() => {
    const blocked = this.isVatBlocked();
    const ivaIds = this.ivaTaxCategoryIdSet();
    const all = this.taxCategoriesSig();
    // P1-4 — combinación legal (espejo del 400 PROD_TAX_COMBO_001): lo que
    // chocaría con la selección actual se muestra deshabilitado con el motivo.
    const selectedIds = new Set(this.selectedTaxCategoryIds() || []);
    const selected = all.filter((c) => selectedIds.has(c.id));
    return all.map((cat) => {
      const rawRate = cat.rate ?? cat.tax_rates?.[0]?.rate ?? 0;
      const rate = parseFloat(String(rawRate));
      const finalRate = isNaN(rate) ? 0 : rate;
      const isIva = ivaIds.has(cat.id);
      const lock = blocked && isIva;
      const comboReason = lock ? null : taxCategoryBlockReason(cat, selected);
      return {
        value: cat.id,
        label: `${cat.name} (${(finalRate * 100).toFixed(0)}%)`,
        description: lock
          ? 'Requiere ser responsable de IVA ante la DIAN'
          : (comboReason ?? cat.description),
        disabled: lock || !!comboReason,
        icon: lock ? 'lock' : comboReason ? 'ban' : undefined,
      };
    });
  });

  /**
   * Mapa de estado inclusivo (true = impuesto incluido en PVP, false = adicional)
   * indexado por id de categoría de impuesto.
   */
  readonly taxInclusiveMap = signal<Record<number, boolean>>({});

  /**
   * Ids de impuestos seleccionados en el formulario, leídos reactivamente vía señal.
   */
  readonly selectedTaxCategoryIds = toSignal(
    this.productForm.get('tax_category_ids')!.valueChanges.pipe(
      startWith(this.productForm.get('tax_category_ids')!.value || []),
      map((ids: any) => (Array.isArray(ids) ? ids.map(Number) : [])),
    ),
    { initialValue: [] as number[] },
  );

  /**
   * "Tarifa por tiempo de la estación" sin modo de reserva elegido deja el servicio
   * sin disponibilidad en línea: se preselecciona "Reserva libre" y la persona
   * puede cambiarla.
   */
  private readonly presetStationRateBookingMode = this.productForm
    .get('rental_pricing_mode')!
    .valueChanges.pipe(takeUntilDestroyed())
    .subscribe((mode) => {
      const bookingMode = this.productForm.get('booking_mode');
      if (mode === 'station_rate' && bookingMode && !bookingMode.value) {
        bookingMode.setValue('free_booking');
      }
    });

  /**
   * Categorías de impuestos seleccionadas en el formulario, para pintar sus chips
   * interactivos de inclusión / adición.
   */
  readonly selectedTaxCategories = computed<TaxCategory[]>(() => {
    const ids = this.selectedTaxCategoryIds() || [];
    const all = this.taxCategoriesSig();
    return ids
      .map((id) => all.find((c) => c.id === id))
      .filter((c): c is TaxCategory => !!c);
  });

  /**
   * C3 (Parte C): `legacyTaxCategories` guarda nombre y tipo de las categorías
   * asignadas al producto (para rotular las que el listado ya no ofrece, p. ej. ICA).
   * `taxCategoriesLoaded` evita pintarlas como «ya no se ofrece» antes de que
   * llegue el listado.
   */
  private readonly legacyTaxCategories = signal<
    Record<
      number,
      { name?: string; tax_type?: string | null; rateFraction?: number }
    >
  >({});
  private readonly taxCategoriesLoaded = signal(false);
  private readonly taxCategoriesFailed = signal(false);

  /**
   * C3: categorías asignadas que el backend ya no lista (ICA y retenciones
   * legadas). Se conservan en el payload hasta que la persona las quite; el
   * precio no cambia por mostrarlas y el estimado las sigue sumando, igual que
   * el cobro del backend (H18).
   */
  readonly hiddenTaxAssignments = computed<{ id: number; label: string }[]>(() =>
    computeHiddenTaxAssignments(
      this.selectedTaxCategoryIds() || [],
      new Set(this.taxCategoriesSig().map((c) => c.id)),
      this.legacyTaxCategories(),
      this.taxCategoriesLoaded()
        ? 'loaded'
        : this.taxCategoriesFailed()
          ? 'failed'
          : 'pending',
    ),
  );

  isTaxInclusive(taxId: number): boolean {
    return resolveTaxInclusive(taxId, this.taxInclusiveMap(), this.allTaxCategories);
  }

  setTaxInclusive(taxId: number, isInclusive: boolean): void {
    this.taxInclusiveMap.update((m) => ({ ...m, [taxId]: isInclusive }));
  }

  removeTaxCategory(taxId: number): void {
    const current: number[] =
      this.productForm.get('tax_category_ids')?.value || [];
    this.productForm
      .get('tax_category_ids')
      ?.setValue(current.filter((id) => id !== taxId));
    // F-032: quitar el impuesto borra su entrada; al re-añadirlo rige el
    // catálogo, no un valor resucitado.
    this.taxInclusiveMap.set(withoutTaxFromMap(this.taxInclusiveMap(), taxId));
  }

  taxInclusiveHint(taxId: number): string {
    // F-019: el hint deja claro que lo guardado por producto manda y el
    // catálogo solo es el punto de partida para productos nuevos.
    return this.isTaxInclusive(taxId)
      ? 'Incluido en el precio de ESTE producto (el catálogo solo propone el inicial). Click para cambiarlo a adicional.'
      : 'Adicional sobre el precio de ESTE producto (el catálogo solo propone el inicial). Click para cambiarlo a incluido.';
  }

  getTaxRatePercent(tax: TaxCategory): number {
    const raw = tax.rate ?? tax.tax_rates?.[0]?.rate ?? 0;
    const val = Number(raw);
    if (!Number.isFinite(val) || val < 0) return 0;
    const percent = val > 1 ? val : val * 100;
    return Math.round(percent * 100) / 100;
  }

  stateOptions: SelectorOption[] = [
    { value: ProductState.ACTIVE, label: 'Activo' },
    { value: ProductState.INACTIVE, label: 'Inactivo' },
  ];

  /**
   * Opciones del selector "Tipo de Producto". "Plato preparado"
   * (product_type='prepared') solo se ofrece a tiendas con industria
   * `restaurant`, o si el producto en edición ya es 'prepared' (para no
   * perder el valor al editarlo en una tienda mal configurada).
   */
  readonly productTypeOptions = computed<{ value: string; label: string }[]>(
    () => {
      this.formUpdateTrigger(); // reactividad ante cambios del formulario
      const current = this.productForm?.get('product_type')?.value;
      const base = [{ value: 'physical', label: 'Producto Físico' }];
      // "Servicio" solo con la industria `service` activa (o al editar un
      // servicio ya creado en una tienda mal configurada, para no perder el
      // valor). Mismo patrón que "Plato preparado" con la industria restaurant.
      if (this.isServiceIndustry() || current === 'service') {
        base.push({ value: 'service', label: 'Servicio' });
      }
      if (this.isRestaurant() || current === 'prepared') {
        base.push({ value: 'prepared', label: 'Plato preparado' });
      }
      return base;
    },
  );

  /** Display unit of the service duration (S2): minutes are what the backend stores, the unit only changes how it is typed. */
  serviceDurationUnitOptions: SelectorOption[] = [
    { value: 'minute', label: 'Minutos' },
    { value: 'hour', label: 'Horas' },
    { value: 'day', label: 'Días' },
  ];

  // 'none' = an ordinary service that only uses the station (sent as null): never a rental by default.
  rentalPricingModeOptions: SelectorOption[] = [
    { value: 'none', label: 'No es un alquiler' },
    { value: 'fixed_price', label: 'Precio fijo del pase' },
    { value: 'station_rate', label: 'Tarifa por tiempo de la estación' },
  ];

  private static readonly DURATION_UNIT_MINUTES: Record<string, number> = { minute: 1, hour: 60, day: 1440 };

  /** Shown amount (in the chosen unit) to stored minutes. */
  private durationToMinutes(amount: unknown, unit: unknown): number | undefined {
    // QUI-1122: only a whole number >= 1 (the typed text, "1,5" included, never rounds).
    const value = parseDurationAmount(typeof amount === 'string' ? amount : Number(amount ?? NaN));
    if (value === null) return undefined;
    return value * (ProductCreatePageComponent.DURATION_UNIT_MINUTES[String(unit)] ?? 1);
  }

  /** True when the duration block is on screen (QUI-1122 P3-3: hidden fields never block a save). */
  private isDurationVisible(): boolean {
    return this.isService && this.serviceAgenda().duration;
  }

  /**
   * Stored minutes to the whole number shown in its saved unit (QUI-1122): 1 080 000 min
   * saved in days reopens as 750 days. Legacy data that is not an exact multiple of its unit
   * reopens in minutes.
   */
  private durationForDisplay(minutes: number | null | undefined, unit: string | null | undefined): { amount: number | null; unit: string } {
    return durationInUnit(minutes, unit);
  }

  /** Loads a stored variant duration (minutes + unit) into the amount + unit shown in the form. */
  private variantDurationFields(v: {
    service_duration_minutes?: number | null;
    service_duration_unit?: string | null;
  }): { duration_amount: number | null; duration_unit: string } {
    const shown = this.durationForDisplay(v.service_duration_minutes, v.service_duration_unit);
    return { duration_amount: shown.amount, duration_unit: shown.unit };
  }

  serviceModalityOptions: SelectorOption[] = [
    { value: 'in_person', label: 'Presencial' },
    { value: 'virtual', label: 'Virtual' },
    { value: 'hybrid', label: 'Híbrido' },
  ];

  servicePricingTypeOptions: SelectorOption[] = [
    { value: 'per_hour', label: 'Por hora' },
    { value: 'per_session', label: 'Por sesión' },
    { value: 'package', label: 'Paquete' },
    { value: 'subscription', label: 'Suscripción' },
  ];

  get isService(): boolean {
    return this.productForm.get('product_type')?.value === 'service';
  }

  get preparationTimeMinutesControl(): FormControl<number | null> {
    return this.productForm.get('preparation_time_minutes') as FormControl<
      number | null
    >;
  }

  get hasDuplicateSkus(): boolean {
    const skus = this.generatedVariants
      .map((v) => v.sku?.trim())
      .filter((s) => s && s.length > 0);
    return new Set(skus).size !== skus.length;
  }

  get hasVariantEdits(): boolean {
    return this.generatedVariants.length > 0;
  }

  onProductTypeChange(value: string): void {
    if (value === 'service') {
      this.productForm.patchValue({
        track_inventory: false,
        pricing_type: 'unit',
        weight: 0,
        dimensions: { length: 0, width: 0, height: 0 },
        stock_quantity: 0,
      });
    } else {
      this.productForm.patchValue({
        track_inventory: true,
        service_duration_minutes: null,
        service_duration_unit: 'minute',
        rental_pricing_mode: 'none',
        service_modality: null,
        service_pricing_type: null,
        plan_duration_days: null,
        plan_duration_nights: null,
        plan_price_mode: initialPlanPriceMode(),
        plan_departure_mode: null,
        plan_min_pax: null,
        plan_max_pax: null,
        plan_includes: '',
        plan_excludes: '',
        plan_recommendations: '',
        requires_booking: false,
        booking_mode: null,
        booking_slot_capacity: null,
        is_recurring: false,
        is_eligible_for_home_service: false,
        service_instructions: '',
        service_arrival_time: null,
        is_consultation: false,
        send_preconsultation: false,
        consultation_template_id: null,
        preconsultation_template_id: null,
      });
    }
  }

  private syncPricingTypeControlState(isService: boolean): void {
    const pricingTypeControl = this.productForm.get('pricing_type');
    if (!pricingTypeControl) return;

    if (isService) {
      if (pricingTypeControl.value !== 'unit') {
        pricingTypeControl.setValue('unit', { emitEvent: false });
      }
      if (pricingTypeControl.enabled) {
        pricingTypeControl.disable({ emitEvent: false });
      }
      return;
    }

    if (pricingTypeControl.disabled) {
      pricingTypeControl.enable({ emitEvent: false });
    }
  }

  // Variants State
  hasVariants = false;
  variantAttributes: VariantAttribute[] = [];
  generatedVariants: GeneratedVariant[] = [];
  removedVariantKeys = new Set<string>();

  // Routes a barcode scan to the currently-focused barcode input.
  // Default = product-level barcode (preserves simple-product scan behavior).
  protected readonly scanTarget = signal<
    | { kind: 'product' }
    | { kind: 'variant'; index: number }
    | { kind: 'presentation'; tierId: number }
  >({ kind: 'product' });
  expandedVariantIndex = signal<number | null>(null);
  stockTransferMode: 'first' | 'distribute' | 'reset' | null = null;
  readonly originalBaseStock = signal(0);
  readonly originalHadVariants = signal(false);

  /**
   * Stock con el que llegó cada variante existente, por id.
   *
   * El backend lee `stock_quantity` de una variante como CANTIDAD OBJETIVO: si
   * recibe 0 y el almacén tiene 24, escribe un ajuste de −24. Y el valor que
   * pintaba esta pantalla venía del espejo denormalizado, que podía estar
   * rancio. Devolverlo tal cual convertía "guardar un cambio de precio" en una
   * baja de inventario silenciosa. Por eso el stock de una variante existente
   * sólo viaja cuando el usuario lo tocó de verdad.
   */
  private readonly loadedVariantStock = new Map<number, number>();

  /**
   * Stock que viaja en el payload de una variante.
   *
   * `undefined` significa "no toques el inventario": el backend salta entero el
   * bloque de ajuste. Se devuelve para toda variante existente cuyo campo el
   * usuario no modificó, porque el valor cargado es un espejo denormalizado y
   * reenviarlo sin querer valía un ajuste a la baja. Una variante nueva sí lo
   * manda: ahí el número es una intención real de quien la está creando.
   */
  private variantStockToSend(
    variant: any,
    trackInventory: boolean,
  ): number | undefined {
    if (!trackInventory) return undefined;

    const current = Number(variant?.stock ?? 0);
    const variantId = variant?.id != null ? Number(variant.id) : null;

    if (variantId == null || !this.loadedVariantStock.has(variantId)) {
      return current;
    }

    const loaded = this.loadedVariantStock.get(variantId)!;
    return current === loaded ? undefined : current;
  }

  // ─── Multi-tarifa state (Phase 4) ───────────────────────────────────────
  /** Master rows for the "Precios por Tarifa" table. */
  readonly priceTierRows = signal<PriceTierOverrideRow[]>([]);
  readonly isLoadingPriceTiers = signal(false);
  readonly hasLoadedPriceTiers = signal(false);

  /** True while persisting overrides during onSubmit. */
  readonly isSyncingOverrides = signal(false);

  // New Attribute Input
  newAttributeName = '';
  newAttributeValue = '';
  currentAttributeValues: string[] = [];

  // Quick create modals state
  isCategoryCreateOpen = false;
  isBrandCreateOpen = false;
  isTaxCategoryCreateOpen = false;
  isImageSourceModalOpen = signal(false);
  private pendingImagesScroll = false;
  readonly imageModalMode = signal<'add' | 'edit'>('add');
  readonly imageEditSourceUrl = signal<string | null>(null);
  readonly editingImageIndex = signal<number | null>(null);
  readonly isImageAiEnhanceModalOpen = signal(false);
  readonly aiEnhanceImageUrl = signal<string | null>(null);
  readonly aiEnhanceImageIndex = signal<number | null>(null);
  readonly aiModalMode = signal<'enhance' | 'generate'>('enhance');
  readonly pendingCropSourceUrl = signal<string | null>(null);

  // Variant image modals state (paridad con producto base)
  readonly isVariantImageModalOpen = signal(false);
  readonly isVariantImageEditModalOpen = signal(false);
  readonly isVariantAiModalOpen = signal(false);
  readonly variantAiModalMode = signal<'enhance' | 'generate'>('enhance');
  readonly pendingVariantCropSourceUrl = signal<string | null>(null);
  readonly editingVariantIndex = signal<number | null>(null);
  readonly editingVariantImageUrl = computed<string | null>(() => {
    const idx = this.editingVariantIndex();
    if (idx === null) return null;
    return this.generatedVariants[idx]?.image_url ?? null;
  });
  readonly variantAiSourceImageUrl = computed<string | null>(() => {
    return this.pendingVariantCropSourceUrl() ?? this.editingVariantImageUrl();
  });
  readonly remainingImageSlots = computed(() => {
    this.imageListVersion();
    return Math.max(0, 5 - this.imageUrls.length);
  });
  isAdjustmentModalOpen = false;
  isAdjusting = false;
  adjustmentLocationOptions: SelectorOption[] = [];

  // Trigger for computed units to react to non-signal form state changes
  private formUpdateTrigger = signal(0);

  readonly productHeaderActions = computed<StickyHeaderActionButton[]>(() => {
    this.formUpdateTrigger(); // Dependency
    if (this.bookingStations().length) return [];
    return [
      {
        id: 'photos',
        label: 'Fotos',
        icon: 'image-plus',
        variant: 'secondary',
      },
      {
        id: 'save',
        label: this.isEditMode() ? 'Guardar' : 'Crear',
        icon: this.isEditMode() ? 'save' : 'plus',
        variant: 'primary',
        loading: this.isSubmitting(),
        disabled: this.isSubmitting(),
      },
    ];
  });

  /**
   * Fase 1: soft-exclusivity between `is_ingredient` and `is_sellable`.
   *
   * Form-level rule: turning ON `is_ingredient` forces `is_sellable=false`,
   * and turning ON `is_sellable` forces `is_ingredient=false`. We use the
   * previous value snapshot so we only push the OPPOSITE flag, never both
   * (avoids ping-pong). `{ emitEvent: false }` prevents the patched control
   * from re-triggering `valueChanges` and re-entering this method.
   *
   * The DB does NOT carry a hard constraint (per the plan), so a dual-role
   * product (insumo + vendible) remains possible by editing the API directly
   * — this is a UX guardrail, not a data rule.
   */
  private applyIngredientSellableSoftExclusivity(value: any): void {
    const isIngredient = !!value?.is_ingredient;
    const isSellable = value?.is_sellable === undefined || value?.is_sellable === null
      ? true
      : !!value.is_sellable;
    const ingCtrl = this.productForm?.get('is_ingredient');
    const sellCtrl = this.productForm?.get('is_sellable');
    if (!ingCtrl || !sellCtrl) return;
    const prevIng = !!this.lastIngredientFlag;
    const prevSell = this.lastSellableFlag === undefined
      ? true
      : !!this.lastSellableFlag;
    this.lastIngredientFlag = isIngredient;
    this.lastSellableFlag = isSellable;
    // Only react to the field that actually flipped.
    // Con la naturaleza de uso, "Es insumo" en un producto de Venta significa
    // "También se usa como ingrediente" (la salsa): sigue siendo vendible.
    const isSaleNature =
      (this.productForm?.get('usage_nature')?.value ?? 'sale') === 'sale';
    if (isIngredient !== prevIng) {
      if (isIngredient && !isSaleNature && sellCtrl.value !== false) {
        sellCtrl.patchValue(false, { emitEvent: false });
        this.lastSellableFlag = false;
      }
      // Al activar "Es insumo": un insumo siempre es Producto Físico
      // (nunca servicio ni plato preparado) y nunca un combo/menú fijo.
      // Forzamos esos valores y ocultamos sus controles en el template.
      if (isIngredient && !isSaleNature) {
        this.productForm
          .get('product_type')
          ?.patchValue('physical', { emitEvent: false });
        this.productForm.get('is_combo')?.patchValue(false, { emitEvent: false });
      }
      // Al desactivar "Es insumo": un producto que deja de ser insumo mantiene
      // stock_uom_id / purchase_uom_id y el validador cross-field
      // `uomDimensionMismatch` los evalúa SIEMPRE (aunque los selectores estén
      // ocultos) → bloqueo irresoluble. Reseteamos ambas UoM al apagarse.
      if (!isIngredient) {
        this.resetUomControls();
      }
    }
    if (isSellable !== prevSell) {
      if (isSellable && ingCtrl.value !== false) {
        ingCtrl.patchValue(false, { emitEvent: false });
        this.lastIngredientFlag = false;
        // Encender "vendible" apaga "insumo" de forma indirecta → mismo reset.
        this.resetUomControls();
      }
    }
  }

  /**
   * Resetea las FKs de unidad de medida (stock_uom_id / purchase_uom_id) cuando
   * el producto deja de ser insumo. `uomDimensionMatchValidator` evalúa ambas
   * SIEMPRE (aunque los selectores queden ocultos), así que dejarlas con valor
   * produce un `uomDimensionMismatch` irresoluble para el usuario.
   * `{ emitEvent: false }` evita re-entrar en el valueChanges que dispara esta
   * lógica.
   */
  private resetUomControls(): void {
    this.productForm.patchValue(
      { stock_uom_id: null, purchase_uom_id: null },
      { emitEvent: false },
    );
    // QUI-978 — sin stock no hay UoMs de venta que valgan.
    this.saleUomIds.set([]);
    this.principalSaleUomId.set(null);
    this.resetSaleUnit();
    this.productForm.updateValueAndValidity({ emitEvent: false });
  }
  /** Last seen is_ingredient value (used to detect the just-flipped field). */
  private lastIngredientFlag: boolean | null = null;
  /** Last seen is_sellable value (undefined = not seen yet; treat as true). */
  private lastSellableFlag: boolean | undefined = undefined;

  /**
   * Fase 1: when the product is a "pure ingredient"
   * (`is_ingredient && !is_sellable`), we hide retail-sale constructs in the
   * template and force the persisted payload to neutral values:
   *  - base_price, sale_price/is_on_sale, allow_pos_price_override,
   *    has_multiple_price_tiers + enabled_price_tier_ids, available_for_ecommerce,
   *    is_featured, online_purchase_url.
   *
   * Implementation: we use Angular Reactive Form `disable()` + `reset()` on
   * the controls so they are excluded from `value` and skipped on submit.
   * We also drop the `Validators.required` on `base_price` while the
   * ingredient flag is on (a pure ingredient does not need a sale price).
   *
   * Idempotent: safe to call from a valueChanges subscription and from an
   * effect that watches `isPureIngredient()`.
   */
  private applyIngredientRetailControls(): void {
    const form = this.productForm;
    if (!form) return;
    // isPureIngredient depends on the form, so guard with a reactive form
    // check. formUpdateTrigger is read by isIngredient() / isSellable() so
    // we touch it for an explicit dependency on every form change.
    this.formUpdateTrigger();
    const pure = this.isPureIngredient();
    // Un insumo (puro o no) nunca se publica ni se destaca en la tienda.
    const anyIngredient =
      !!form.get('is_ingredient')?.value || this.isNonSaleNature();
    const ingredientBlocked = new Set([
      'available_for_ecommerce',
      'is_featured',
    ]);
    const controls: Array<[string, unknown]> = [
      ['base_price', 0],
      ['is_on_sale', false],
      ['allow_pos_price_override', false],
      ['has_multiple_price_tiers', false],
      ['available_for_ecommerce', false],
      ['is_featured', false],
    ];
    for (const [name, neutral] of controls) {
      const ctrl = form.get(name);
      if (!ctrl) continue;
      const block = ingredientBlocked.has(name) ? anyIngredient : pure;
      if (block) {
        if (ctrl.enabled) ctrl.disable({ emitEvent: false });
        // Reset to neutral so persisted payload never carries sale data.
        ctrl.reset(neutral, { emitEvent: false });
      } else {
        if (ctrl.disabled) ctrl.enable({ emitEvent: false });
      }
    }
    // base_price required-ness: drop when pure ingredient; restore otherwise.
    const basePriceCtrl = form.get('base_price');
    if (basePriceCtrl) {
      const validators = (basePriceCtrl as any).validator
        ? [(basePriceCtrl as any).validator]
        : [];
      // We rebuild a minimal validator set: clear required when pure,
      // otherwise re-add the original required + min(0) pair via the
      // helper. Easier and safer: store the original validator on first
      // call, then swap.
      const w = basePriceCtrl as any;
      if (!w.__origBasePriceValidator) {
        w.__origBasePriceValidator = w.validator;
      }
      if (pure) {
        w.setValidators(null);
      } else if (w.__origBasePriceValidator) {
        w.setValidators(w.__origBasePriceValidator);
      }
      basePriceCtrl.updateValueAndValidity({ emitEvent: false });
    }
    // online_purchase_url + promotions list
    const onlineUrlCtrl = form.get('online_purchase_url');
    if (onlineUrlCtrl) {
      if (pure) {
        if (onlineUrlCtrl.enabled) onlineUrlCtrl.disable({ emitEvent: false });
        onlineUrlCtrl.reset(null, { emitEvent: false });
      } else if (onlineUrlCtrl.disabled) {
        onlineUrlCtrl.enable({ emitEvent: false });
      }
    }
    // Multi-tier ids: empty list when pure.
    const tierIdsCtrl = form.get('enabled_price_tier_ids');
    if (tierIdsCtrl) {
      if (pure) {
        if (tierIdsCtrl.enabled) tierIdsCtrl.disable({ emitEvent: false });
        tierIdsCtrl.reset([], { emitEvent: false });
      } else if (tierIdsCtrl.disabled) {
        tierIdsCtrl.enable({ emitEvent: false });
      }
    }
    // QUI-978 — un insumo puro no se vende: sin UoMs de venta.
    if (pure) {
      this.saleUomIds.set([]);
      this.principalSaleUomId.set(null);
    }
    // Promotions are stored on a sibling form/sub-form; we handle the
    // common one if present.
    const promoCtrl = form.get('promotions');
    if (promoCtrl) {
      if (pure) {
        if (promoCtrl.enabled) promoCtrl.disable({ emitEvent: false });
        promoCtrl.reset([], { emitEvent: false });
      } else if (promoCtrl.disabled) {
        promoCtrl.enable({ emitEvent: false });
      }
    }
    // sale_price is a nested control under sale_price group in some forms;
    // if it lives at root we reset it.
    const salePriceCtrl = form.get('sale_price');
    if (salePriceCtrl) {
      if (pure) {
        if (salePriceCtrl.enabled) salePriceCtrl.disable({ emitEvent: false });
        salePriceCtrl.reset(0, { emitEvent: false });
      } else if (salePriceCtrl.disabled) {
        salePriceCtrl.enable({ emitEvent: false });
      }
    }
  }

  constructor() {
    // Hidrata la sección "Unidad de venta" en cuanto hay catálogo y producto.
    effect(() => {
      const source = this.saleUnitSource();
      if (!source || this.uomOptions().length === 0) return;
      untracked(() => {
        this.hydrateSaleUnit(source);
        this.saleUnitSource.set(null);
      });
    });
    // PR #1062 error 1 — con unidad principal, la escala del precio no es
    // libre: el selector "El precio de venta es" la refleja y queda bloqueado
    // (el backend impone el mismo valor al guardar). Sin principal vuelve a
    // ser editable.
    effect(() => {
      const scale = this.principalPriceScale();
      untracked(() => {
        const ctrl = this.productForm?.get('price_unit_quantity');
        if (!ctrl) return;
        if (scale == null) {
          if (ctrl.disabled) ctrl.enable({ emitEvent: false });
          return;
        }
        if (Number(ctrl.value) !== scale) ctrl.setValue(scale);
        if (ctrl.enabled) ctrl.disable({ emitEvent: false });
        this.formUpdateTrigger.update((t) => t + 1);
      });
    });
    // Deep-link desde otros módulos: si llegan queryParams (ej. ?is_combo=true&product_type=prepared)
    // los aplicamos al form. Usamos toSignal(queryParamMap) para que sea reactivo.
    const queryParamsSignal = toSignal(this.route.queryParamMap, {
      initialValue: this.route.snapshot.queryParamMap,
    });
    effect(() => {
      const params = queryParamsSignal();
      const isCombo = params.get('is_combo') === 'true';
      const productType = params.get('product_type');
      if (isCombo || productType) {
        const patch: any = {};
        if (productType) patch.product_type = productType;
        if (isCombo) {
          patch.is_combo = true;
          patch.is_sellable = true;
          patch.is_ingredient = false;
          // un combo suele ser prepared
          if (!productType) patch.product_type = 'prepared';
        }
        this.productForm.patchValue(patch, { emitEvent: false });
      }
    });

    // Sincronizar trigger con cambios del formulario
    this.productForm.valueChanges
      .pipe(takeUntilDestroyed())
      .subscribe((value: any) => {
        this.formUpdateTrigger.update((v) => v + 1);
        // Espejar requires_booking en signal para effect reactivo
        const next = !!value?.requires_booking;
        if (next !== this.requiresBookingSig()) {
          this.requiresBookingSig.set(next);
        }
        // Fase 1: soft-exclusivity between is_ingredient and is_sellable.
        // We use the previous value (lastSnapshot) to detect the toggle that
        // the user just flipped, so we only push the counter-flag in one
        // direction (no infinite ping-pong). `{ emitEvent: false }` keeps
        // the patched control from re-triggering this same subscription.
        this.applyIngredientSellableSoftExclusivity(value);
        this.normalizeVariantTrackingForParent();
      });

    // Re-apply retail-controls neutralization whenever the "is pure
    // ingredient" state changes, including on edit-load. We watch the form
    // valueChanges (already wired above) and re-evaluate here so disabled
    // controls and required validators stay in sync with the latest flag.
    effect(() => {
      // touch the deps so this runs on every relevant change
      const _pure = this.isPureIngredient();
      const _store = this.storeSupportsIngredients();
      this.applyIngredientRetailControls();
    });
    this.productForm.statusChanges
      .pipe(takeUntilDestroyed())
      .subscribe(() => this.formUpdateTrigger.update((v) => v + 1));
    this.productForm
      .get('product_type')
      ?.valueChanges.pipe(takeUntilDestroyed())
      .subscribe((productType) => {
        this.syncPricingTypeControlState(productType === 'service');
      });
    this.syncPricingTypeControlState(this.isService);

    // QUI-432: fuera de restaurante el stock de un combo son sus productos
    // incluidos; al marcarlo combo se deja de controlar su inventario propio
    // para que POS y tienda en línea lo ofrezcan.
    this.productForm
      .get('is_combo')
      ?.valueChanges.pipe(takeUntilDestroyed())
      .subscribe((isCombo) => this.syncComboInventoryTracking(!!isCombo));

    // F4 — Gate "no responsable de IVA": si el comercio no es responsable y el
    // usuario agrega una categoría IVA, revertimos el cambio (emitEvent:false
    // para no reentrar) y abrimos el modal de activación fiscal. INC/ICA/
    // retenciones no se tocan; las lecturas nunca se bloquean.
    this.productForm
      .get('tax_category_ids')
      ?.valueChanges.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((ids: number[] | null) => {
        if (!this.isVatBlocked()) return;
        const selected = Array.isArray(ids) ? ids : [];
        const ivaIds = this.ivaTaxCategoryIdSet();
        const hasIva = selected.some((id) => ivaIds.has(id));
        if (!hasIva) return;
        const filtered = selected.filter((id) => !ivaIds.has(id));
        this.productForm
          .get('tax_category_ids')
          ?.setValue(filtered, { emitEvent: false });
        this.fiscalGate.openVatResponsibleGate();
      });

    // Auto-cargar proveedores cuando se activa requires_booking (o al entrar en edit con el flag ya activo)
    effect(() => {
      const enabled = this.requiresBookingSig();
      const pid = this.productId;
      if (enabled && pid) {
        this.loadProviders(pid);
        this.loadAllProviders();
      } else if (!enabled) {
        this.assignedProviders.set([]);
      }
    });

    // Asegurar que la moneda esté cargada
    this.currencyService.loadCurrency();
    this.loadDataCollectionTemplates();
    afterNextRender(() => {
      this.loadCategoriesAndBrands();
    });

    // Verificar draft del modal de creación rápida
    const navState = history.state;
    if (navState?.draft) {
      this.applyDraftData(navState.draft);
    }

    this.takeIntakeDraft();

    this.missingPhotos.attached
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((photo) => this.onPhotoAttached(photo));

    // Check for ID in route to determine edit mode
    this.route.params.subscribe((params: Params) => {
      if (!params['id'] && this.pendingIntakeDraft) {
        // Creación: no hay nada que cargar del servidor; se aplica ya.
        queueMicrotask(() => this.applyIntakeDraft());
      }
      if (params['id']) {
        this.productId = +params['id'];
        this.isEditMode.set(true);
        this.loadProduct(this.productId);
        this.loadIntakeTemplateLink(this.productId);
        this.loadPromotionOptions();
        this.loadProductPromotions(this.productId);
      }
    });

    // Scan-to-fill: a barcode scan (gated by barcode_scanner.enabled) is routed
    // to whichever barcode input is currently focused (scanTarget). Default is the
    // product-level barcode, preserving simple-product behavior.
    this.barcodeService.scans$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((code) => {
        const target = this.scanTarget();
        // Pistolear la caja con el foco en su fila escribe el código de ESA
        // presentación, no el del producto: es el gesto natural del comerciante
        // que tiene el empaque en la mano.
        if (target.kind === 'presentation') {
          if (this.priceTierRows().some((r) => r.tier.id === target.tierId)) {
            this.updateTierOverrideBarcode(target.tierId, code);
            return;
          }
        }
        if (target.kind === 'variant') {
          const variant = this.generatedVariants[target.index];
          if (variant) {
            variant.barcode = code;
            // Zoneless reactive refresh: reassign the array (same pattern used by
            // the variant image-update handlers) so the focused input re-renders.
            this.generatedVariants = [...this.generatedVariants];
            return;
          }
        }
        this.productForm.get('barcode')?.setValue(code);
      });

    // QUI-504: autogen del slug desde el nombre, con override manual.
    // Patrón replicado de store-create-modal.component.ts:661-718 — solo
    // autogenramos si el slug está vacío, así un edit manual gana sin tener
    // que trackear un flag `dirty` separado.
    this.setupAutoSlugGeneration();
  
    // QUI-651 — Auto-cargar estaciones KDS cuando la tienda es restaurante o el producto es preparado.
    // El effect resuelve la condición de carrera donde storeSettings$ o loginIndustries$
    // emiten tras la construcción inicial del componente (especialmente en tablets/móvil/recarga).
    effect(() => {
      if (this.isPhysicalKitchen()) return;
      if (this.isRestaurant() || this.isPreparedProduct()) {
        this.loadKdsStations();
      }
    });

    // Las estaciones de servicio solo existen en tiendas con industria `service`;
    // en las demás el endpoint responde 403, así que ni se consulta. El effect
    // también cubre el caso en que las industrias llegan tras la construcción.
    effect(() => {
      if (!this.isServiceIndustry()) return;
      untracked(() => this.loadServiceStations(this.productId ?? undefined));
    });
}

  /**
   * Autogen del slug desde el nombre del producto.
   *
   * Reglas:
   *  - El slug sigue al nombre mientras esté vacío o siga siendo el último
   *    valor que generamos nosotros. Antes solo se generaba con el slug vacío,
   *    así que con la primera tecla del nombre quedaba fijo en una letra
   *    («C» → «c») y el backend lo rechazaba (`@MinLength(2)`).
   *  - Si el operador escribe su propio slug, deja de coincidir con el
   *    generado y ya no se toca (override manual).
   *  - En edición nunca sigue al nombre (solo completa un slug vacío), para
   *    no cambiar la URL pública de un producto existente.
   *  - `ProductUtils.generateProductSlug` normaliza (minúsculas, sin acentos
   *    ni caracteres especiales) y garantiza mínimo 3 caracteres
   *    («A» → «a-producto»).
   *  - `emitEvent: false` para que el valueChanges del slug no dispare
   *    validaciones ni otros listeners en cascada.
   */
  private lastAutoSlug: string | null = null;

  private setupAutoSlugGeneration(): void {
    this.productForm
      .get('name')
      ?.valueChanges.pipe(takeUntilDestroyed())
      .subscribe((name: string) => {
        const slugControl = this.productForm.get('slug');
        if (!slugControl) return;
        const current = slugControl.value;
        // En edición solo se completa un slug vacío (productos viejos sin slug):
        // nunca se sigue al nombre, para no cambiar la URL pública.
        const followsName =
          !current || (!this.isEditMode() && current === this.lastAutoSlug);
        if (!followsName) return;
        const next = name?.trim() ? ProductUtils.generateProductSlug(name) : '';
        this.lastAutoSlug = next || null;
        slugControl.setValue(next, { emitEvent: false });
      });
  }

  private applyDraftData(draft: any): void {
    this.productForm.patchValue({
      name: draft.name || '',
      description: draft.description || '',
      base_price: draft.base_price || 0,
      stock_quantity: draft.stock_quantity || 0,
      track_inventory: draft.track_inventory ?? true,
      min_stock_level: draft.min_stock_level ?? null,
      allow_pos_price_override: draft.allow_pos_price_override ?? false,
      sku: draft.sku || '',
      barcode: draft.barcode || '',
      category_ids: draft.category_ids || [],
      brand_ids: draft.brand_id ? [draft.brand_id] : [],
      tax_category_ids: draft.tax_category_ids || [],
      fiscal_category_code: draft.fiscal_category_code ?? null,
      iva_excluded: draft.iva_excluded === true,
      state: draft.state || ProductState.ACTIVE,
      account_code: draft.account_code ?? null,
    });
    if (draft.tax_inclusive_map) {
      this.taxInclusiveMap.set({
        ...this.taxInclusiveMap(),
        ...normalizeTaxInclusiveMap(draft.tax_inclusive_map),
      });
    }
  }

  loadPromotionOptions(): void {
    this.promotionsService.getPromotions({ limit: 200 }).subscribe((res) => {
      this.promotionOptions.set(
        res.data.map((p: any) => ({
          value: p.id,
          label: p.name,
          description: `${p.type === 'percentage' ? p.value + '%' : '$' + p.value} — ${p.state}`,
        })),
      );
    });
  }

  loadProductPromotions(productId: number): void {
    this.productsService.getProductPromotions(productId).subscribe((promos) => {
      this.productPromotionIds.set(promos.map((p: any) => p.id));
    });
  }

  onPromotionsChange(ids: (string | number)[]): void {
    if (!this.productId) return;
    const numericIds = ids.map((id) => Number(id));
    this.productsService
      .updateProductPromotions(this.productId, numericIds)
      .subscribe({
        next: (promos) => {
          this.productPromotionIds.set(promos.map((p: any) => p.id));
          this.toastService.success('Promociones actualizadas');
        },
        error: () => {
          this.toastService.error('Error al actualizar promociones');
        },
      });
  }

  generateOnlinePurchaseLink(): void {
    if (!this.productId || this.isGeneratingOnlinePurchaseLink()) return;

    this.isGeneratingOnlinePurchaseLink.set(true);
    this.productsService.generateOnlinePurchaseLink(this.productId).subscribe({
      next: (result) => {
        const currentProduct = this.onlinePurchaseProduct();
        const updatedProduct = {
          ...(currentProduct || this.product || ({} as Product)),
          online_purchase_url: result.online_purchase_url || null,
          online_purchase_qr_code:
            result.online_purchase_qr_code || result.qr_data_url || null,
          online_purchase_domain_id: result.online_purchase_domain_id || null,
          online_purchase_domain_hostname: result.domain_hostname || null,
          online_purchase_generated_at:
            result.online_purchase_generated_at || null,
          online_purchase_ready: result.online_purchase_ready,
          online_purchase_status_reason: result.online_purchase_status_reason,
          online_purchase_status_message: result.online_purchase_status_message,
        } as Product;

        this.product = updatedProduct;
        this.productMinStockLevel.set(updatedProduct?.min_stock_level ?? null);
        this.onlinePurchaseProduct.set(updatedProduct);
        this.toastService.success('Link y QR de compra online generados');
        this.isGeneratingOnlinePurchaseLink.set(false);
      },
      error: (err: any) => {
        const message =
          typeof err === 'string' ? err : extractApiErrorMessage(err);
        this.toastService.error(
          message || 'No se pudo generar el QR de compra online',
        );
        this.isGeneratingOnlinePurchaseLink.set(false);
      },
    });
  }

  copyOnlinePurchaseLink(): void {
    const url = this.onlinePurchaseUrl();
    if (!url) return;

    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(url)
        .then(() => this.toastService.success('Link copiado'))
        .catch(() => this.copyOnlinePurchaseLinkFallback(url));
      return;
    }

    this.copyOnlinePurchaseLinkFallback(url);
  }

  copyName(): void {
    const name = this.productForm.get('name')?.value?.trim();
    if (!name) return;

    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(name)
        .then(() => this.toastService.success('Nombre copiado'))
        .catch(() => {});
    }
  }

  openOnlinePurchaseLink(): void {
    const url = this.onlinePurchaseUrl();
    if (!url || typeof window === 'undefined') return;
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  downloadOnlinePurchaseQr(): void {
    const qrCode = this.onlinePurchaseQrCode();
    if (!qrCode || typeof document === 'undefined') return;

    const link = document.createElement('a');
    const slug = this.onlinePurchaseProduct()?.slug || 'producto';
    link.href = qrCode;
    link.download = `${slug}-qr-compra-online.png`;
    link.click();
  }

  private copyOnlinePurchaseLinkFallback(url: string): void {
    if (typeof document === 'undefined') {
      this.toastService.error('No se pudo copiar el link');
      return;
    }

    const textarea = document.createElement('textarea');
    textarea.value = url;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();

    try {
      document.execCommand('copy');
      this.toastService.success('Link copiado');
    } catch {
      this.toastService.error('No se pudo copiar el link');
    } finally {
      document.body.removeChild(textarea);
    }
  }

  loadDataCollectionTemplates(): void {
    this.http
      .get<any>(`${environment.apiUrl}/store/data-collection/templates`)
      .pipe(map((r: any) => r.data || []))
      .subscribe({
        next: (templates: any[]) => {
          this.dataCollectionTemplates.set(
            templates.map((t: any) => ({
              id: t.id,
              name: t.name,
              productIds: (t.products || []).map(
                (p: any) => p.product_id || p.product?.id,
              ),
            })),
          );
        },
        error: () => {}, // Silently fail — not critical
      });
  }

  createDefaultConsultationTemplates(): void {
    this.creatingDefaultTemplate.set(true);
    const body = {
      name: 'Plantilla General de Consulta',
      description: 'Formulario estándar para registro de atenciones, diagnóstico y notas clínicas del paciente/cliente.',
      entity_type: 'booking',
      status: 'active',
      icon: 'clipboard-list',
    };

    this.http
      .post<any>(`${environment.apiUrl}/store/data-collection/templates`, body)
      .pipe(
        finalize(() => this.creatingDefaultTemplate.set(false)),
      )
      .subscribe({
        next: (res: any) => {
          const created = res?.data || res;
          this.toastService.success('Plantilla de consulta creada exitosamente');
          this.loadDataCollectionTemplates();
          if (created?.id) {
            this.productForm.get('consultation_template_id')?.setValue(created.id);
            this.productForm.get('preconsultation_template_id')?.setValue(created.id);
          }
        },
        error: () => {
          this.toastService.error('Error al crear plantilla de consulta');
        },
      });
  }

  /**
   * "Diseñar": abre el editor de plantillas en ESTA pestaña. Antes guarda el
   * avance del formulario (sessionStorage) para recuperarlo al volver; si el
   * servicio aún no tiene formulario, crea uno vacío y lo deja elegido.
   */
  readonly designingIntakeTemplate = signal(false);

  openTemplateManager(): void {
    const goToEditor = (templateId: number) => {
      this.saveIntakeDraft(templateId);
      const [path, query = ''] = this.router.url.split('?');
      const params = new URLSearchParams(query);
      params.set('restoreDraft', '1');
      this.router.navigate(['/admin/data-collection/templates', templateId, 'edit'], {
        queryParams: { returnTo: `${path}?${params.toString()}` },
      });
    };
    const current = Number(this.intakeTemplateId()) || 0;
    if (current) {
      goToEditor(current);
      return;
    }
    this.designingIntakeTemplate.set(true);
    const name = String(this.productForm.get('name')?.value || '').trim();
    this.dataCollectionTemplatesService
      .create({ name: `Formulario ${name || 'del servicio'}`, entity_type: 'service_session', status: 'active', sections: [] })
      .subscribe({
        next: (template) => {
          this.designingIntakeTemplate.set(false);
          goToEditor(template.id);
        },
        error: (error) => {
          this.designingIntakeTemplate.set(false);
          this.toastService.error(extractApiErrorMessage(error) || 'No fue posible crear el formulario.');
        },
      });
  }

  /** Plantillas de consulta: se gestionan en su listado (pestaña aparte, como antes). */
  openTemplatesListInNewTab(): void {
    window.open('/admin/data-collection/templates', '_blank');
  }

  private intakeDraftKey(): string {
    // `takeIntakeDraft()` corre antes de que `route.params` asigne `productId`: el id
    // de la ruta evita leer `:new` al volver al editar un producto existente.
    const id = this.productId ?? this.route.snapshot.paramMap.get('id');
    return `vendix:product-intake-draft:${id ?? 'new'}`;
  }

  private saveIntakeDraft(templateId: number): void {
    try {
      sessionStorage.setItem(
        this.intakeDraftKey(),
        JSON.stringify({ form: this.productForm.getRawValue(), intake_template_id: templateId }),
      );
    } catch {
      /* Sin storage (modo privado): se vuelve sin borrador. */
    }
  }

  /** Borrador pendiente de aplicar al volver del editor (solo con ?restoreDraft=1). */
  private pendingIntakeDraft: { form: Record<string, unknown>; intake_template_id: number } | null = null;
  /** Plantilla elegida en el editor; gana sobre el vínculo guardado aunque este llegue después. */
  private restoredIntakeTemplateId: number | null = null;

  private takeIntakeDraft(): void {
    if (this.route.snapshot.queryParamMap.get('restoreDraft') !== '1') return;
    try {
      const raw = sessionStorage.getItem(this.intakeDraftKey());
      sessionStorage.removeItem(this.intakeDraftKey());
      this.pendingIntakeDraft = raw ? JSON.parse(raw) : null;
    } catch {
      this.pendingIntakeDraft = null;
    }
    // Quita el parámetro para que recargar no vuelva a aplicar el borrador.
    this.router.navigate([], { queryParams: { restoreDraft: null }, queryParamsHandling: 'merge', replaceUrl: true });
  }

  /** Reaplica lo que el usuario llevaba (sobre lo cargado del servidor) y elige la plantilla. */
  private applyIntakeDraft(): void {
    const draft = this.pendingIntakeDraft;
    if (!draft) return;
    this.pendingIntakeDraft = null;
    this.productForm.patchValue(draft.form ?? {});
    this.productForm.markAsDirty();
    this.restoredIntakeTemplateId = Number(draft.intake_template_id) || 0;
    this.intakeTemplateId.set(this.restoredIntakeTemplateId);
    this.loadDataCollectionTemplates();
    this.toastService.info('Recuperamos lo que llevabas del producto. Guarda para conservar los cambios.');
  }


  onIntakeTemplateChange(value: number | string | null): void {
    this.intakeTemplateId.set(Number(value) || 0);
  }

  private loadIntakeTemplateLink(productId: number): void {
    this.dataCollectionTemplatesService
      .getProductTemplate(productId)
      .subscribe({
        next: (templateId) => {
          const id = Number(templateId) || 0;
          this.originalIntakeTemplateId.set(id);
          // Volviendo del editor, la plantilla elegida allí gana sobre la guardada.
          this.intakeTemplateId.set(this.restoredIntakeTemplateId ?? id);
        },
        error: () => {}, // No crítico: el selector queda en "Sin formulario"
      });
  }

  /**
   * Persiste el vínculo producto → formulario de recepción solo si cambió.
   * Nunca rechaza: un fallo se avisa con un warning y el guardado del producto
   * sigue su curso.
   */
  // --- Estaciones donde se presta el servicio ("Requiere estación de servicio") ---

  /** Estaciones activas de la tienda; vacío (y sección oculta) si la tienda no usa estaciones. */
  readonly serviceStationOptions = signal<Array<{ value: number; label: string }>>([]);
  readonly productStationIds = signal<number[]>([]);
  private readonly originalProductStationIds = signal<number[]>([]);

  private loadServiceStations(productId?: number): void {
    this.http
      .get<any>(`${environment.apiUrl}/store/service-stations?limit=100&status=active`)
      .subscribe({
        next: (res) => {
          const rows = res?.data?.data ?? res?.data ?? [];
          this.serviceStationOptions.set((Array.isArray(rows) ? rows : []).map((s: any) => ({ value: s.id, label: s.name })));
        },
        error: () => this.serviceStationOptions.set([]), // 403: la tienda no tiene la industria Servicios
      });
    if (!productId) return;
    this.http.get<any>(`${environment.apiUrl}/store/service-stations/by-product/${productId}`).subscribe({
      next: (res) => {
        const ids: number[] = res?.data?.station_ids ?? [];
        this.productStationIds.set(ids);
        this.originalProductStationIds.set(ids);
      },
      error: () => {},
    });
  }

  /** Guarda en qué estaciones se presta el servicio, solo si cambió. Nunca rechaza. */
  /** Opción especial del selector: marca o desmarca todas las estaciones de una vez. */
  private static readonly ALL_STATIONS = -1;

  readonly stationSelectorOptions = computed(() => [
    { value: ProductCreatePageComponent.ALL_STATIONS, label: 'Todas las estaciones' },
    ...this.serviceStationOptions(),
  ]);

  /** Valor mostrado: incluye "Todas" cuando cada estación está marcada. */
  readonly stationSelectorValue = computed(() => {
    const ids = this.productStationIds();
    const all = this.serviceStationOptions().map((o) => o.value);
    return all.length && all.every((id) => ids.includes(id)) ? [ProductCreatePageComponent.ALL_STATIONS, ...ids] : ids;
  });

  onStationSelectorChange(value: Array<string | number>): void {
    const ALL = ProductCreatePageComponent.ALL_STATIONS;
    const next = (value ?? []).map(Number);
    const wasAll = this.stationSelectorValue().includes(ALL);
    const all = this.serviceStationOptions().map((o) => o.value);
    if (next.includes(ALL) && !wasAll) {
      this.productStationIds.set(all); // marcó "Todas"
    } else if (!next.includes(ALL) && wasAll && next.length === all.length) {
      this.productStationIds.set([]); // desmarcó "Todas"
    } else {
      this.productStationIds.set(next.filter((id) => id !== ALL));
    }
  }

  /** Modo diferido: guarda la plantilla elegida con el id del producto recién creado. */
  private async syncTemplateAssignment(productId: number | undefined): Promise<void> {
    if (!productId || this.isEditMode()) return;
    try {
      await this.templateAssignment()?.saveFor(productId);
    } catch {
      this.toastService.warning(
        'Producto guardado, pero no se pudo guardar la plantilla del mensaje. Elígela de nuevo desde el producto.',
      );
    }
  }

  private syncProductStations(productId: number | undefined, isService: boolean): Promise<void> {
    const next = isService && this.productForm.get('requires_station')?.value ? [...this.productStationIds()].sort() : [];
    const prev = [...this.originalProductStationIds()].sort();
    if (!productId || !this.serviceStationOptions().length || JSON.stringify(next) === JSON.stringify(prev)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.http
        .put<any>(`${environment.apiUrl}/store/service-stations/by-product/${productId}`, { station_ids: next })
        .subscribe({
          next: () => {
            this.originalProductStationIds.set(next);
            resolve();
          },
          error: () => {
            this.toastService.warning('Producto guardado, pero no se pudieron asignar las estaciones.');
            resolve();
          },
        });
    });
  }

  private syncIntakeTemplateLink(productId: number | undefined, isService: boolean): Promise<void> {
    // Los formularios de recepción son de estaciones: fuera de la industria `service` no se tocan (403).
    if (!this.isServiceIndustry()) return Promise.resolve();
    const next = isService ? this.intakeTemplateId() : 0;
    if (!productId || next === this.originalIntakeTemplateId()) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.dataCollectionTemplatesService
        .setProductTemplate(productId, next || null)
        .subscribe({
          next: () => {
            this.originalIntakeTemplateId.set(next);
            resolve();
          },
          error: () => {
            this.toastService.warning(
              'Producto guardado, pero no se pudo vincular el formulario de recepción.',
            );
            resolve();
          },
        });
    });
  }

  private createForm(): FormGroup {
    const form = this.fb.group(
      {
        name: [
          '',
          [
            Validators.required,
            notBlankValidator(2),
            Validators.maxLength(255),
          ],
        ],
        slug: [
          '',
          [
            // Patrón: ^[a-z0-9-]+$ — sin espacios, mayúsculas, acentos ni caracteres
            // especiales. El error en BD (slug con espacio al final de copy-paste)
            // bloquea el detail del ecommerce con "Producto no disponible" — ver QUI-504.
            Validators.maxLength(255),
            ValidationUtils.slugValidator(),
            // notBlankValidator NO se aplica aquí porque slug es opcional (se
            // autogenera desde nombre). Solo bloquea si alguien escribe solo
            // espacios. Verificamos en onSubmit si quedó solo-espacios.
          ],
        ],
        description: [''],
        cost_price: [0, [Validators.min(0)]],
        profit_margin: [0, [Validators.min(0)]],
        base_price: [0, [Validators.required, Validators.min(0)]],
        is_on_sale: [false],
        sale_price: [0, [Validators.min(0)]],
        available_for_ecommerce: [true],
        is_featured: [false],
        allow_pos_price_override: [false],
        sku: ['', [Validators.maxLength(100)]],
        barcode: ['', [Validators.maxLength(64)]],
        scale_code: [
          null as number | null,
          [Validators.min(1), Validators.max(999999), Validators.pattern(/^\d+$/)],
        ],
        stock_quantity: [0, [Validators.min(0)]],
        track_inventory: [true],
        min_stock_level: [null, [Validators.min(0)]],
        requires_serial_numbers: [false],
        category_ids: [[] as number[]],
        brand_ids: [[]],
        tax_category_ids: [[] as number[]],
        fiscal_category_code: [null as string | null],
        iva_excluded: [false],
        weight: [0, [Validators.min(0)]],
        dimensions: this.fb.group({
          length: [0, [Validators.min(0)]],
          width: [0, [Validators.min(0)]],
          height: [0, [Validators.min(0)]],
        }),
        state: [ProductState.ACTIVE],
        pricing_type: ['unit' as const],
        product_type: ['physical' as const],
        // QUI-1122: whole number (>= 1) in the picked unit; picking a unit never converts it.
        service_duration_minutes: [null as number | null, [Validators.min(1), Validators.pattern(/^\d+$/)]],
        service_duration_unit: ['minute'],
        rental_pricing_mode: ['none'],
        service_modality: [null],
        service_pricing_type: [null],
        plan_duration_days: [null, [Validators.min(1)]],
        plan_duration_nights: [null, [Validators.min(0)]],
        plan_price_mode: [initialPlanPriceMode()],
        plan_departure_mode: [null],
        plan_min_pax: [null, [Validators.min(1)]],
        plan_max_pax: [null, [Validators.min(1)]],
        plan_includes: [''],
        plan_excludes: [''],
        plan_recommendations: [''],
        requires_booking: [false],
        requires_station: [false],
        booking_mode: [null],
        // Ticket B: seats of the service without a professional (free / hybrid); empty = no limit.
        booking_slot_capacity: [null as number | null, [Validators.min(1), Validators.max(1000)]],
        is_recurring: [false],
        recurrence_interval_days: [30, [Validators.required, Validators.min(1)]],
        service_instructions: [''],
        // QUI-1090 F8: arrival time (HH:mm) of a service that lasts days.
        service_arrival_time: [null as string | null, [Validators.pattern(/^([01]\d|2[0-3]):[0-5]\d$/)]],
        is_consultation: [false],
        send_preconsultation: [false],
        consultation_template_id: [null],
        preconsultation_template_id: [null],
        preparation_time_minutes: [null as number | null],
        // QUI-651 — estacion de preparacion del plato. NULL significa "cae en el
        // KDS por defecto de la tienda", que es lo que hace funcionar el caso de
        // una sola estacion sin configurar nada. Solo significativo para
        // product_type='prepared'.
        kds_id: [null as number | null],
        // QUI-1278 — entrega por KDS de un producto que no se prepara:
        // 'inherit' = según la tienda (null), 'yes' = true, 'no' = false.
        kds_delivery: ['inherit' as 'inherit' | 'yes' | 'no'],
        // QUI-1518 — igual, para la comanda impresa. No depende del anterior.
        paper_delivery: ['inherit' as 'inherit' | 'yes' | 'no'],
        // Multi-tarifa (Phase 4). Empaque ahora vive en cada tarifa.
        has_multiple_price_tiers: [false],
        // Si la tienda en línea ofrece TAMBIÉN la unidad suelta junto a las
        // presentaciones. Encendido por defecto: es como se comporta el POS.
        offer_loose_unit: [true],
        // Naturaleza de uso: venta (default), insumo o uso interno.
        usage_nature: ['sale'],
        // ===== Restaurant Suite toggles (Fase B) =====
        is_sellable: [true],
        is_ingredient: [false],
        is_combo: [false],
        is_batch_produced: [false],
        // Dónde se produce (Cocina / Planta) y planta concreta (vacío = principal).
        production_site: [null as 'kitchen' | 'plant' | null],
        production_plant_id: [null as number | null],
        // Appointment redesign phase 2 — per-product home-service
        // eligibility. The form template only renders this toggle when
        // `service_modality === 'in_person'`, but we still seed it as
        // a FormControl so PATCHes that don't change modality don't
        // accidentally drop the value.
        is_eligible_for_home_service: [false],
        // ===== UoM FKs (Fase UoM) =====
        // The legacy string fields `stock_unit` / `purchase_unit` /
        // `purchase_to_stock_factor` remain untouched for backfill. The
        // FKs below are the source of truth once a UoM is picked.
        stock_uom_id: [null as number | null],
        purchase_uom_id: [null as number | null],
        // Escala del precio (price unit): a cuántas unidades de stock
        // corresponde `base_price`. 1 = precio por unidad, el comportamiento
        // de siempre.
        price_unit_quantity: [1 as number],
        // Subcuenta PUC con la que se acredita el ingreso al facturar. Vacío =
        // mapping contable por defecto de la organización.
        account_code: [null as string | null],
      },
      {
        validators: [
          saleLessThanBaseValidator(),
          uomDimensionMatchValidator((id: number | null) => this.uomDimensionById(id)),
        ],
      },
    );

    this.setupPriceCalculations(form);
    return form;
  }

  private setupPriceCalculations(form: FormGroup): void {
    const costCtrl = form.get('cost_price');
    const marginCtrl = form.get('profit_margin');
    const basePriceCtrl = form.get('base_price');

    // Anchoring model (QUI-425):
    //  - cost_price is an ANCHOR  → editing cost re-derives profit_margin
    //    so base_price stays put.
    //  - base_price is an ANCHOR → editing base_price re-derives profit_margin.
    //  - profit_margin is the LEVER → editing margin re-derives base_price
    //    (intentional: user is asking "what would this sell for at X%?").
    costCtrl?.valueChanges.subscribe(() => this.recalculateMarginFromCost(form));
    marginCtrl?.valueChanges.subscribe(() => this.recalculateBasePriceFromMargin(form));
    basePriceCtrl?.valueChanges.subscribe(() => this.recalculateMarginFromBasePrice(form));

    // Variants priced at the product's base price inherit it: keep them on it.
    let previousBase = Number(basePriceCtrl?.value || 0);
    basePriceCtrl?.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((value) => {
        const nextBase = Number(value || 0);
        const before = this.generatedVariants;
        const after = followBasePrice(before, previousBase, nextBase);
        previousBase = nextBase;
        if (after === before) return;
        after.forEach((v, i) => {
          if (v !== before[i]) this.onVariantPriceChange(v);
        });
        this.generatedVariants = after;
      });
  }

  private isCalculating = false;

  private recalculateBasePriceFromMargin(form: FormGroup): void {
    if (this.isCalculating) return;

    const cost = Number(form.get('cost_price')?.value || 0);
    const margin = Number(form.get('profit_margin')?.value || 0);

    this.isCalculating = true;
    const basePrice = cost * (1 + margin / 100);
    form
      .get('base_price')
      ?.setValue(Number(basePrice.toFixed(2)), { emitEvent: false });
    this.isCalculating = false;
  }

  private recalculateMarginFromCost(form: FormGroup): void {
    if (this.isCalculating) return;

    const cost = Number(form.get('cost_price')?.value || 0);
    const basePrice = Number(form.get('base_price')?.value || 0);

    if (cost > 0) {
      this.isCalculating = true;
      const margin = ((basePrice - cost) / cost) * 100;
      form
        .get('profit_margin')
        ?.setValue(Number(margin.toFixed(2)), { emitEvent: false });
      this.isCalculating = false;
    }
  }

  private recalculateMarginFromBasePrice(form: FormGroup): void {
    if (this.isCalculating) return;

    const cost = Number(form.get('cost_price')?.value || 0);
    const basePrice = Number(form.get('base_price')?.value || 0);

    if (cost > 0) {
      this.isCalculating = true;
      const margin = ((basePrice - cost) / cost) * 100;
      form
        .get('profit_margin')
        ?.setValue(Number(margin.toFixed(2)), { emitEvent: false });
      this.isCalculating = false;
    }
  }

  /**
   * Estimado de exhibición (F-013): especificación de signo, no oráculo de
   * centavos. El total facturable lo define el backend.
   */
  get priceWithTax(): number {
    const basePrice = Number(this.productForm.get('base_price')?.value || 0);
    return this.estimateConfiguredPrice(basePrice);
  }

  get salePriceWithTax(): number {
    const salePrice = Number(this.productForm.get('sale_price')?.value || 0);
    return this.estimateConfiguredPrice(salePrice);
  }

  get saleTaxExplanation(): string {
    const taxes = this.selectedTaxEstimateInputs().filter((tax) => tax.rateFraction > 0);
    if (taxes.length === 0) return 'Sin impuestos configurados';
    if (taxes.every((tax) => tax.inclusive)) return 'Impuestos incluidos en la oferta';
    if (taxes.every((tax) => !tax.inclusive)) return 'Impuestos agregados a la oferta';
    return 'Incluye algunos impuestos; otros se agregan a la oferta';
  }

  /**
   * C3 (D6): nombre, tipo y tarifa de cada categoría asignada. La tarifa es la
   * suma de TODAS sus tarifas, igual que `TaxesService.calculateProductTaxes`
   * en el backend: así una ICA legada que el listado ya no trae sigue sumando
   * en el estimado lo mismo que se cobra.
   */
  private patchLegacyTaxCategories(assignments: ProductTaxAssignmentLike[]): void {
    this.legacyTaxCategories.set(
      Object.fromEntries(
        assignments
          .filter(
            (ta): ta is ProductTaxAssignmentLike & { tax_category_id: number } =>
              ta?.tax_category_id !== undefined,
          )
          .map((ta) => [
            ta.tax_category_id,
            {
              name: ta.tax_categories?.name,
              tax_type: ta.tax_categories?.tax_type,
              rateFraction: (ta.tax_categories?.tax_rates ?? []).reduce(
                (sum: number, r: { rate?: unknown }) =>
                  sum + parseTaxRateFraction(r?.rate),
                0,
              ),
            },
          ]),
      ),
    );
  }

  /**
   * Tarifa (fracción) de una categoría seleccionada: la del listado si la trae;
   * si no (ICA legada oculta, D6), la que el producto ya tenía asignada.
   */
  private selectedTaxRateFraction(id: number): number {
    const taxCat = this.allTaxCategories.find((tc) => tc.id === id);
    if (taxCat) {
      return parseTaxRateFraction(taxCat.rate ?? taxCat.tax_rates?.[0]?.rate ?? 0);
    }
    return this.legacyTaxCategories()[id]?.rateFraction ?? 0;
  }

  private estimateConfiguredPrice(price: number): number {
    return estimatePriceWithTax(price, this.selectedTaxEstimateInputs());
  }

  private selectedTaxEstimateInputs(): Array<{ rateFraction: number; inclusive: boolean }> {
    const selectedTaxIds =
      this.productForm.get('tax_category_ids')?.value || [];
    // F4 — si el comercio no es responsable de IVA, el IVA nunca compone el
    // precio calculado (aunque quedara un id residual en el control).
    const ivaIds = this.ivaTaxCategoryIdSet();
    const blocked = this.isVatBlocked();

    return selectedTaxIds
      .filter((id: number) => !(blocked && ivaIds.has(id)))
      .map((id: number) => ({
        rateFraction: this.selectedTaxRateFraction(id),
        inclusive: this.isTaxInclusive(id),
      }));
  }

  get taxBreakdown(): {
    name: string;
    rate: number;
    amount: number;
    is_inclusive: boolean;
  }[] {
    const basePrice = Number(this.productForm.get('base_price')?.value || 0);
    const selectedTaxIds =
      this.productForm.get('tax_category_ids')?.value || [];
    // F4 — excluir IVA del desglose cuando el comercio no es responsable.
    const ivaIds = this.ivaTaxCategoryIdSet();
    const blocked = this.isVatBlocked();

    let inclusiveRate = 0;
    selectedTaxIds.forEach((id: number) => {
      if (blocked && ivaIds.has(id)) return;
      if (this.isTaxInclusive(id)) {
        inclusiveRate += this.selectedTaxRateFraction(id);
      }
    });

    // F-013: montos de exhibición sobre la base neta estimada, no oráculo.
    const netBase = estimateNetBase(basePrice, inclusiveRate);

    return selectedTaxIds
      .map((id: number) => {
        if (blocked && ivaIds.has(id)) return null;
        const taxCat = this.allTaxCategories.find((tc) => tc.id === id);
        // C3 (D6): una ICA legada oculta también figura, como en el cobro.
        const name =
          taxCat?.name ?? this.legacyTaxCategories()[id]?.name ?? 'Impuesto';
        const finalRate = this.selectedTaxRateFraction(id);
        if (finalRate === 0) return null;
        const isInc = this.isTaxInclusive(id);
        const amount = netBase * finalRate;
        return {
          name,
          rate: finalRate,
          amount,
          is_inclusive: isInc,
        };
      })
      .filter(
        (
          entry: {
            name: string;
            rate: number;
            amount: number;
            is_inclusive: boolean;
          } | null,
        ): entry is {
          name: string;
          rate: number;
          amount: number;
          is_inclusive: boolean;
        } => entry !== null,
      );
  }

  private allTaxCategories: TaxCategory[] = [];

  private loadProduct(id: number): void {
    const attachedBefore = this.attachedPhotos.length;
    this.productsService.getProductById(id).subscribe({
      next: (product: Product) => {
        // QUI-1097: an archived product is a deleted one; it never opens for editing.
        if (product?.state === ProductState.ARCHIVED) {
          this.leaveDeletedProduct();
          return;
        }
        this.product = product;
        this.loadedCostSource.set(product);
        this.savedServicePricingType.set(product?.service_pricing_type ?? null);
        this.loadedArrivalTime = product?.service_arrival_time ?? null;
        this.lodgingUnitType.set(product?.lodging_unit_type ?? null);
        this.bookingStations.set(product?.booking_stations ?? []);
        this.productMinStockLevel.set(product?.min_stock_level ?? null);
        this.onlinePurchaseProduct.set(product);
        this.patchForm(product);
        // Lo que se puso mientras cargaba puede no venir en esta respuesta.
        this.attachedPhotos
          .slice(attachedBefore)
          .forEach((photo) => this.showAttachedPhoto(photo));
        // Volviendo del editor de plantillas: lo que el usuario llevaba va encima de lo cargado.
        this.applyIntakeDraft();
        // Hotelería (R5): the night's name and state follow its room type
        // ("Noche – {tipo}"); getRawValue() still sends them unchanged.
        if (product?.lodging_unit_type) {
          this.productForm.get('name')?.disable({ emitEvent: false });
          this.productForm.get('state')?.disable({ emitEvent: false });
        }
        // Form ya poblado → render con `is_ingredient` resuelto (sin flash).
        this.productLoaded.set(true);
        // Auto-load tier rows if the product already has multi-tarifa enabled.
        if (product.has_multiple_price_tiers) {
          this.loadPriceTiersForProduct(id, product.enabled_price_tier_ids);
        }
        // QUI-431 — resumen de seriales (solo productos serializados; el getter
        // isSerialized lee el form ya parcheado arriba).
        this.loadSerialSummary();
      },
      error: (error: any) => {
        if (error === PRODUCT_DELETED_MESSAGE) {
          this.leaveDeletedProduct();
          return;
        }
        console.error('Error loading product:', error);
        this.toastService.error('Error al cargar el producto');
        this.goBackToList();
      },
    });
  }

  /** QUI-1097: direct URL to a deleted (archived) product → message and back to the list. */
  private leaveDeletedProduct(): void {
    this.toastService.error(PRODUCT_DELETED_MESSAGE);
    this.goBackToList();
  }

  private goBackToList(): void {
    if (this.listBackQueryParams) {
      this.router.navigate(['/admin/products'], {
        queryParams: this.listBackQueryParams,
      });
      return;
    }
    this.router.navigate(['/admin/products']);
  }

  private patchForm(product: Product): void {
    // Extract category IDs from categories (API returns categories directly)
    const categoryIds = (product.categories || [])
      .map((c: ProductCategory) => c.id)
      .filter((id) => id !== undefined);

    // Extract tax category IDs
    const taxCategoryIds = (product.product_tax_assignments || [])
      .map((ta: any) => ta.tax_category_id)
      .filter((id) => id !== undefined);

    // C3: nombre/tipo de lo asignado, para rotular lo que el listado ya no ofrece.
    this.patchLegacyTaxCategories(product.product_tax_assignments || []);

    this.loadedSlugNormalized = product.slug
      ? ProductUtils.generateSlug(product.slug)
      : '';

    // Sincronizar los snapshots de exclusividad con lo guardado ANTES del
    // patch: patchValue emite valueChanges de forma síncrona y, sin esto, la
    // carga se leería como "el usuario acaba de encender Es insumo".
    this.lastIngredientFlag = !!product.is_ingredient;
    this.lastSellableFlag = product.is_sellable !== false;

    this.productForm.patchValue({
      name: product.name,
      // QUI-504: normalizamos el slug heredado al cargar. Los productos
      // creados ANTES de este PR no pasaron por `slugValidator`, así que su
      // slug puede traer mayúsculas, espacios o acentos — justo la data que
      // rompe el detalle del ecommerce. Sin normalizar acá, el control queda
      // inválido y `collectSaveRequirements()` lista "Slug (URL)" como
      // bloqueante, impidiendo guardar CUALQUIER otro campo del producto
      // hasta que el operador arregle el slug a mano.
      //
      // OJO: esta normalización es SOLO para desbloquear el formulario. El
      // slug normalizado NO se persiste salvo que el operador lo edite a
      // mano — ver `resolveSlugForSubmit()`.
      slug: product.slug ? ProductUtils.generateSlug(product.slug) : '',
      description: product.description,
      // cost_price se guarda por unidad de inventario; el editor lo muestra
      // por la unidad principal, igual que el precio.
      cost_price: costPerPrincipal(
        Number(product.cost_price || 0),
        (product as any).price_unit_quantity,
      ),
      profit_margin: product.profit_margin || 0,
      base_price: product.base_price,
      is_on_sale: product.is_on_sale || false,
      sale_price: product.sale_price || 0,
      available_for_ecommerce: product.available_for_ecommerce !== false,
      is_featured: !!product.is_featured,
      allow_pos_price_override: product.allow_pos_price_override === true,
      sku: product.sku,
      barcode: product.barcode,
      scale_code: product.scale_code ?? null,
      stock_quantity: product.stock_quantity,
      track_inventory: product.track_inventory !== false,
      min_stock_level: product.min_stock_level ?? null,
      requires_serial_numbers: product.requires_serial_numbers ?? false,
      category_ids: categoryIds,
      brand_ids: product.brand?.id
        ? [product.brand.id]
        : product.brand_id
          ? [product.brand_id]
          : [],
      tax_category_ids: taxCategoryIds,
      fiscal_category_code: product.fiscal_category_code ?? null,
      iva_excluded: product.iva_excluded === true,
      state: product.state,
      pricing_type:
        (product.pricing_type as any)?.value || product.pricing_type || 'unit',
      product_type: product.product_type || 'physical',
      ...(() => {
        // QUI-1122: every duration (packages included) reopens in the unit it was saved in.
        const shown = this.durationForDisplay(product.service_duration_minutes, product.service_duration_unit);
        return { service_duration_minutes: shown.amount, service_duration_unit: shown.unit };
      })(),
      rental_pricing_mode: product.rental_pricing_mode || 'none',
      service_modality: product.service_modality || null,
      service_pricing_type: product.service_pricing_type || null,
      service_arrival_time: product.service_arrival_time ?? null,
      plan_duration_days: product.plan_duration_days ?? null,
      plan_duration_nights: product.plan_duration_nights ?? null,
      plan_price_mode: initialPlanPriceMode(product),
      plan_departure_mode: product.plan_departure_mode ?? null,
      plan_min_pax: product.plan_min_pax ?? null,
      plan_max_pax: product.plan_max_pax ?? null,
      plan_includes: product.plan_includes ?? '',
      plan_excludes: product.plan_excludes ?? '',
      plan_recommendations: product.plan_recommendations ?? '',
      requires_booking: product.requires_booking || false,
      requires_station: product.requires_station || false,
      booking_mode: product.booking_mode || null,
      booking_slot_capacity: product.booking_slot_capacity ?? null,
      is_recurring: product.is_recurring || false,
      recurrence_interval_days: product.recurrence_interval_days || 30,
      service_instructions: product.service_instructions || '',
      is_consultation: product.is_consultation || false,
      send_preconsultation: product.send_preconsultation || false,
      consultation_template_id: product.consultation_template_id || null,
      preconsultation_template_id:
        (product as any).preconsultation_template_id || null,
      preparation_time_minutes: product.preparation_time_minutes || null,
      kds_id: (product as any).kds_id ?? null,
      kds_delivery: deliveryChoiceOf(product.kds_delivery),
      paper_delivery: deliveryChoiceOf(product.paper_delivery),
      // Multi-tarifa (Phase 4). Empaque ahora vive en cada tarifa.
      has_multiple_price_tiers: !!product.has_multiple_price_tiers,
      // `undefined` en un producto anterior a la columna ⇒ true (se ofrece).
      offer_loose_unit: product.offer_loose_unit !== false,
      // Naturaleza efectiva: el insumo puro anterior a la columna se muestra
      // como Insumo (igual que el badge del listado).
      usage_nature: effectiveUsageNature(product),
      // Restaurant Suite toggles (Fase B)
      is_sellable: product.is_sellable !== false,
      is_ingredient: !!product.is_ingredient,
      is_combo: !!product.is_combo,
      is_batch_produced: !!product.is_batch_produced,
      production_site: product.production_site ?? null,
      production_plant_id: product.production_plant_id ?? null,
      // Appointment redesign phase 2 — load per-product home-service
      // eligibility. Backend returns the field in the product payload
      // (see product.interface.ts); default `false` for legacy rows.
      is_eligible_for_home_service: !!(product as any).is_eligible_for_home_service,
      // UoM FKs (Fase UoM)
      stock_uom_id: (product as any).stock_uom_id ?? null,
      purchase_uom_id: (product as any).purchase_uom_id ?? null,
      price_unit_quantity: Number((product as any).price_unit_quantity ?? 1) || 1,
      account_code: product.account_code ?? null,
      weight: product.weight || 0,
      dimensions: {
        length: product.dimensions?.length || 0,
        width: product.dimensions?.width || 0,
        height: product.dimensions?.height || 0,
      },
    });

    // Providers se auto-cargan vía effect() que observa requiresBookingSig
    // (el patchValue dispara valueChanges → espejea requires_booking en el signal)

    // QUI-978 — hidratar UoMs de venta desde lo persistido (`SaleUomRead`,
    // espejo del `SaleUomView` del backend).
    const persistedSaleUoms: SaleUomRead[] = Array.isArray(product.sale_uoms)
      ? product.sale_uoms
      : [];
    this.saleUomIds.set(
      persistedSaleUoms
        .map((row) => Number(row.uom_id))
        .filter((id) => Number.isFinite(id) && id > 0),
    );
    const persistedPrincipal = persistedSaleUoms.find(
      (row) => row.is_principal === true,
    );
    this.principalSaleUomId.set(
      persistedPrincipal != null
        ? Number(persistedPrincipal.uom_id)
        : (this.saleUomIds()[0] ?? null),
    );

    // Sección "Unidad de venta": se hidrata cuando llega el catálogo y no
    // reescribe nada si el dueño no la toca (S6, D3).
    this.saleUnitOriginal = {
      pricing_type: product.pricing_type ?? null,
      stock_uom_id: (product as any).stock_uom_id ?? null,
      purchase_uom_id: (product as any).purchase_uom_id ?? null,
      price_unit_quantity: (product as any).price_unit_quantity ?? 1,
      sale_uoms: persistedSaleUoms,
    };
    this.saleUnitSource.set(this.saleUnitOriginal);

    // Load images
    if (product.product_images && product.product_images.length > 0) {
      this.imageUrls = product.product_images.map((img: any) => img.image_url);
      this.imageIds = product.product_images.map((img: any) => img.id ?? null);
    } else {
      this.imageUrls = [];
      this.imageIds = [];
    }
    this.replacedImages = [];

    // F-007/F-008/F-022/F-024: la página avanzada es el tercer escritor y usa
    // la MISMA hidratación assignment-first que el modal (helper compartido,
    // registrada como consumidora FB-01/02). Reconstruida desde cero para que
    // el orden patchForm-vs-catálogo no decida el resultado.
    this.taxInclusiveMap.set(
      hydrateTaxInclusiveMap(
        product.product_tax_assignments ?? [],
        this.allTaxCategories,
      ),
    );

    this.activeImageIndex = 0;
    this.mainImageIndex = Math.max(
      0,
      product.product_images?.findIndex((img: any) => !!img.is_main) ?? 0,
    );
    this.imagesTouched.set(false);
    this.refreshImageList();

    // QUI-432: productos incluidos del combo, tal cual se guardaron.
    const loadedComboItems: ComboItemRow[] = (product.combo_items ?? []).map(
      (item: { product_id: number; quantity: number; name?: string }) => ({
        product_id: Number(item.product_id),
        quantity: Number(item.quantity),
        name: item.name,
      }),
    );
    this.comboItems.set(loadedComboItems);
    this.comboItemsSnapshot = this.comboItemsKey(loadedComboItems);

    // Capture original baseline for strict variant/stock transition guards
    this.originalBaseStock.set(Number(product.stock_quantity ?? 0));
    this.originalHadVariants.set(
      !!(product.product_variants && product.product_variants.length > 0),
    );

    // Load variants if present
    if (product.product_variants && product.product_variants.length > 0) {
      this.hasVariants = true;
      this.loadedVariantStock.clear();
      for (const v of product.product_variants) {
        if (v.id != null) {
          this.loadedVariantStock.set(Number(v.id), Number(v.stock_quantity ?? 0));
        }
      }
      this.generatedVariants = product.product_variants.map((v: any) => ({
        id: v.id,
        sku: v.sku,
        barcode: v.barcode ?? '',
        name: v.name || `${product.name} - ${v.sku}`,
        price:
          v.price_override !== undefined && v.price_override !== null
            ? Number(v.price_override)
            : Number(product.base_price),
        cost_price: costPerPrincipal(
          Number(v.cost_price || product.cost_price || 0),
          (product as any).price_unit_quantity,
        ),
        profit_margin: Number(v.profit_margin || product.profit_margin || 0),
        is_on_sale: !!v.is_on_sale,
        sale_price: Number(v.sale_price || 0),
        stock: v.stock_quantity,
        attributes: v.attributes || {},
        image_url: v.product_images?.image_url || undefined,
        image_id: v.product_images?.id ?? v.image_id ?? undefined,
        track_inventory_override:
          v.track_inventory_override === undefined
            ? undefined
            : v.track_inventory_override,
        account_code: v.account_code ?? null,
        ...this.variantDurationFields(v),
      }));

      // Si alguna variante ya trae cuenta propia, el bloque se abre solo: un
      // dato contable ya asignado no puede quedar escondido tras un clic.
      this.isVariantAccountingOpen.set(
        this.generatedVariants.some((v) => !!v.account_code),
      );

      // Reconstruct variantAttributes from loaded variants
      const attributeMap = new Map<string, Set<string>>();
      for (const v of this.generatedVariants) {
        if (v.attributes) {
          for (const [key, value] of Object.entries(v.attributes)) {
            if (!attributeMap.has(key)) attributeMap.set(key, new Set());
            attributeMap.get(key)!.add(String(value));
          }
        }
      }
      this.variantAttributes = Array.from(attributeMap.entries()).map(
        ([name, values]) => ({ name, values: Array.from(values) }),
      );

      this.removedVariantKeys.clear();
      this.normalizeVariantTrackingForParent();
    }
  }

  private loadCategoriesAndBrands(): void {
    this.loadCategories();
    this.loadBrands();
    this.loadTaxCategories();
  }

  private loadCategories(): void {
    this.categoriesService.getAllCategories().subscribe({
      next: (categories: ProductCategory[]) => {
        this.categoryOptions = categories.map((cat: ProductCategory) => ({
          value: cat.id,
          label: cat.name,
          description: cat.description ?? undefined,
        }));
      },
      error: (error: any) => {
        console.error('Error loading categories:', error);
        const message = extractApiErrorMessage(error);
        this.toastService.error(message, 'Error al cargar categorías');
      },
    });
  }

  /**
   * F4 — Filtro defensivo: elimina ids de categorías IVA del payload cuando el
   * comercio no es responsable de IVA. El backend igualmente rechaza con
   * `FISCAL_VAT_NOT_RESPONSIBLE_001`; esto evita el viaje de ida/vuelta.
   */
  private sanitizeTaxCategoryIds(ids: number[]): number[] {
    if (!this.isVatBlocked()) return ids;
    const ivaIds = this.ivaTaxCategoryIdSet();
    return ids.filter((id) => !ivaIds.has(id));
  }

  private loadTaxCategories(): void {
    this.taxesService.getTaxCategories().subscribe({
      next: (taxCategories: TaxCategory[]) => {
        this.allTaxCategories = taxCategories;
        // F4 — alimenta el signal; `taxCategoryOptions` es un computed que
        // deriva las opciones (con candado en IVA si el comercio no es
        // responsable). Ver declaración de `taxCategoryOptions`.
        this.taxCategoriesSig.set(taxCategories);
        this.taxCategoriesLoaded.set(true);
        // F-024: solo rellena entradas ausentes; la asignación ya hidratada
        // nunca se sobrescribe con el default del catálogo.
        const map = { ...this.taxInclusiveMap() };
        for (const cat of taxCategories) {
          if (map[cat.id] === undefined) {
            map[cat.id] = catalogInclusiveDefault(cat);
          }
        }
        this.taxInclusiveMap.set(map);
      },
      error: (error: any) => {
        console.error('Error loading tax categories:', error);
        this.taxCategoriesFailed.set(true);
        const message = extractApiErrorMessage(error);
        this.toastService.error(
          message,
          'Error al cargar categorías de impuestos',
        );
      },
    });
  }

  private loadBrands(): void {
    this.brandsService.getAllBrands().subscribe({
      next: (brands: Brand[]) => {
        this.brandOptions = brands.map((brand: Brand) => ({
          value: brand.id,
          label: brand.name,
          description: brand.description ?? undefined,
        }));

        // Re-set the brand value to force selector sync after options load
        const brandControl = this.productForm.get('brand_ids');
        if (brandControl?.value) {
          const currentValue = brandControl.value;
          brandControl.setValue(currentValue);
        }
      },
      error: (error: any) => {
        console.error('Error loading brands:', error);
        const message = extractApiErrorMessage(error);
        this.toastService.error(message, 'Error al cargar marcas');
      },
    });
  }

  get totalVariantStock(): number {
    return this.generatedVariants.reduce(
      (sum, v) => sum + (Number(v.stock) || 0),
      0,
    );
  }

  /** Cuántas variantes declaran cuenta propia (el resto hereda del producto). */
  get variantsWithAccountCount(): number {
    return this.generatedVariants.filter((v) => !!v.account_code).length;
  }

  toggleVariants(isChecked: boolean): void {
    if (isChecked) {
      // Multi-tarifa ⊕ variantes. Multi-tarifa gana: si el producto ya se vende
      // en presentaciones, el camino para usar variantes es desactivarla, no
      // apilar los dos ejes. El backend lo rechaza igual
      // (PRODUCT_TIERS_VARIANTS_EXCLUSIVE); acá se dice ANTES de perder el
      // trabajo de configurar atributos.
      if (this.isMultiTierEnabled) {
        this.dialogService
          .confirm({
            title: 'Multi-tarifa desactiva variantes',
            message:
              'Este producto se vende en presentaciones (multi-tarifa): bulto y kilo, rollo y metro. ' +
              'Las variantes y las presentaciones son excluyentes porque el precio y el descuento de stock ' +
              'no pueden depender de dos ejes a la vez. Desactiva multi-tarifa si necesitas variantes.',
            confirmText: 'Entendido',
            cancelText: 'Cancelar',
            confirmVariant: 'primary',
          })
          .then(() => {});
        return;
      }

      const currentSku = this.productForm.get('sku')?.value;
      if (!currentSku || currentSku.trim() === '') {
        this.dialogService
          .confirm({
            title: 'SKU requerido',
            message:
              'Para activar variantes necesitas configurar un SKU para el producto. Las variantes generan sus SKUs a partir del SKU del producto.',
            confirmText: 'Entendido',
            cancelText: 'Cancelar',
            confirmVariant: 'primary',
          })
          .then(() => {});
        return;
      }

      // Solo hay stock que redistribuir si el producto maneja inventario.
      const currentStock = this.productForm.get('stock_quantity')?.value || 0;
      const tracksInventory = !!this.productForm.get('track_inventory')?.value;
      if (this.isEditMode() && tracksInventory && currentStock > 0) {
        this.showStockTransferDialog(currentStock);
        return;
      }

      this.stockTransferMode = null;
      this.applyVariantToggle(true);
    } else {
      if (this.isEditMode() && this.generatedVariants.length > 0) {
        const totalVariantStock = this.totalVariantStock;
        this.dialogService
          .confirm({
            title: 'Desactivar variantes',
            message: `Al desactivar variantes, el stock de todas las variantes (${totalVariantStock} unidades) se transferirá al stock base del producto. Las variantes serán eliminadas.`,
            confirmText: 'Desactivar variantes',
            cancelText: 'Cancelar',
            confirmVariant: 'danger',
          })
          .then((confirmed: boolean) => {
            if (confirmed) {
              this.applyVariantToggle(false);
            }
          });
        return;
      }
      this.applyVariantToggle(false);
    }
  }

  private showStockTransferDialog(currentStock: number): void {
    this.dialogService
      .confirm({
        title: 'Transferir stock a variantes',
        message: `El producto tiene ${currentStock} unidades en stock. ¿Cómo deseas manejar el stock al activar variantes?`,
        confirmText: 'Asignar todo a la primera variante',
        cancelText: 'Cancelar',
        confirmVariant: 'primary',
      })
      .then(async (result: boolean) => {
        if (!result) {
          const distribute = await this.dialogService.confirm({
            title: 'Distribuir stock',
            message: `¿Deseas distribuir las ${currentStock} unidades equitativamente entre todas las variantes?`,
            confirmText: 'Distribuir equitativamente',
            cancelText: 'Cancelar',
            confirmVariant: 'primary',
          });
          if (distribute) {
            this.stockTransferMode = 'distribute';
            this.applyVariantToggle(true);
          }
          return;
        }
        this.stockTransferMode = 'first';
        this.applyVariantToggle(true);
      });
  }

  private applyVariantToggle(isChecked: boolean): void {
    this.hasVariants = isChecked;

    const priceControl = this.productForm.get('base_price');
    const stockControl = this.productForm.get('stock_quantity');

    if (this.hasVariants) {
      priceControl?.clearValidators();
      stockControl?.clearValidators();
      if (this.variantAttributes.length === 0) {
        this.variantAttributes.push({ name: '', values: [] });
      }
    } else {
      priceControl?.setValidators([Validators.required, Validators.min(0)]);
      stockControl?.setValidators([Validators.min(0)]);
    }
    priceControl?.updateValueAndValidity();
    stockControl?.updateValueAndValidity();
  }

  // Variant Attribute Management
  addQuickAttribute(name: string): void {
    // Don't add if an attribute with the same name already exists
    if (
      this.variantAttributes.some(
        (a) => a.name.toLowerCase() === name.toLowerCase(),
      )
    ) {
      this.toastService.warning(`El atributo "${name}" ya existe`);
      return;
    }
    this.variantAttributes.push({ name, values: [] });
  }

  addAttribute(): void {
    this.variantAttributes.push({ name: '', values: [] });
  }

  removeAttribute(index: number): void {
    this.variantAttributes.splice(index, 1);
    // Auto-reconcile when attributes change
    this.reconcileVariants();
  }

  addAttributeValue(attrIndex: number, event: Event): void {
    const attr = this.variantAttributes[attrIndex];
    const input = event.target;
    if (!(input instanceof HTMLInputElement)) return;

    const value = input.value.trim();
    if (!attr || !value) return;

    input.value = '';

    if (!attr.values.includes(value)) {
      attr.values.push(value);
      // Auto-generate only after the attribute has a name. This keeps
      // existing variants intact while the user is still configuring a row.
      if (!attr.name.trim()) return;
      this.reconcileVariants();
    }
  }

  removeAttributeValue(attrIndex: number, valueIndex: number): void {
    this.variantAttributes[attrIndex].values.splice(valueIndex, 1);
    // Auto-reconcile when values change
    this.reconcileVariants();
  }

  generateVariants(showToast = false): void {
    // Auto-generation: just reconcile variants from current attributes
    this.reconcileVariants();
  }

  /**
   * Non-destructive variant reconciliation.
   * Matches existing variants by sorted attribute key, preserving custom edits.
   */
  private reconcileVariants(): void {
    const validAttributes = this.variantAttributes.filter(
      (attr) => attr.name && attr.values.length > 0,
    );

    if (validAttributes.length === 0) {
      this.generatedVariants = [];
      return;
    }

    const combinations = this.cartesian(validAttributes.map((a) => a.values));
    const basePrice = this.productForm.get('base_price')?.value || 0;
    const baseCost = this.productForm.get('cost_price')?.value || 0;
    const baseMargin = this.productForm.get('profit_margin')?.value || 0;
    const baseSku = this.productForm.get('sku')?.value || '';

    // Build a lookup of existing variants by stable key
    const existingMap = new Map<string, GeneratedVariant>();
    for (const v of this.generatedVariants) {
      const key = ProductUtils.getVariantKey(v.attributes);
      existingMap.set(key, v);
    }

    const newVariants: GeneratedVariant[] = [];

    for (const combo of combinations) {
      const attributes: Record<string, string> = {};
      let nameSuffix = '';
      let skuSuffix = '';

      validAttributes.forEach((attr, index) => {
        const value = combo[index];
        attributes[attr.name] = value;
        nameSuffix += ` ${value}`;
        skuSuffix += `-${value.toUpperCase().substring(0, 3)}`;
      });

      const key = ProductUtils.getVariantKey(attributes);

      // Skip manually removed variants
      if (this.removedVariantKeys.has(key)) continue;

      // Reuse existing variant if attributes match
      const existing = existingMap.get(key);
      if (existing) {
        newVariants.push(existing);
        continue;
      }

      // New stock-tracked product variants manage their own stock. Variants for
      // products sold on demand inherit the parent availability instead.
      newVariants.push({
        name: `${this.productForm.get('name')?.value || 'Product'}${nameSuffix}`,
        sku: baseSku ? `${baseSku}${skuSuffix}` : '',
        price: basePrice,
        cost_price: baseCost,
        profit_margin: baseMargin,
        is_on_sale: false,
        sale_price: 0,
        stock: 0,
        attributes,
        track_inventory_override:
          this.getDefaultVariantTrackInventoryOverride(),
        duration_amount: null,
        duration_unit: 'minute',
      });
    }

    this.generatedVariants = newVariants;
  }

  private getDefaultVariantTrackInventoryOverride(): boolean | undefined {
    return this.productForm.get('track_inventory')?.value === true
      ? true
      : undefined;
  }

  private normalizeVariantTrackingForParent(): void {
    if (this.productForm.get('track_inventory')?.value === true) return;

    let changed = false;
    this.generatedVariants = this.generatedVariants.map((variant) => {
      if (variant.track_inventory_override !== true) return variant;

      changed = true;
      return {
        ...variant,
        track_inventory_override: undefined,
      };
    });

    if (changed) {
      this.formUpdateTrigger.update((value) => value + 1);
    }
  }

  confirmAttributeName(attrIndex: number, event: Event): void {
    event.preventDefault();
    this.onAttributeNameBlur(attrIndex);
  }

  onAttributeNameBlur(attrIndex: number): void {
    const attr = this.variantAttributes[attrIndex];
    if (!attr || !attr.name.trim()) return;

    attr.name = attr.name.trim();

    // Only reconcile if there are values to generate variants with
    if (attr.values.length > 0) {
      this.reconcileVariants();
    }
  }

  private cartesian(args: any[][]): any[] {
    const r: any[] = [];
    const max = args.length - 1;
    function helper(arr: any[], i: number) {
      for (let j = 0, l = args[i].length; j < l; j++) {
        const a = arr.slice(0); // clone arr
        a.push(args[i][j]);
        if (i == max) r.push(a);
        else helper(a, i + 1);
      }
    }
    if (args.length > 0) helper([], 0);
    return r;
  }

  // --- Variant Pricing (anchored: cost & price drive margin; margin drives price) ---
  private variantIsCalculating = false;

  // Anchoring model (QUI-425): cost is an ANCHOR → editing cost re-derives
  // profit_margin so price stays put.
  onVariantCostChange(variant: GeneratedVariant): void {
    if (this.variantIsCalculating) return;
    const cost = Number(variant.cost_price || 0);
    const price = Number(variant.price || 0);
    if (cost > 0) {
      this.variantIsCalculating = true;
      variant.profit_margin = Number(
        (((price - cost) / cost) * 100).toFixed(2),
      );
      this.variantIsCalculating = false;
    }
  }

  // LEVER: editing margin explicitly → recalculate price.
  onVariantMarginChange(variant: GeneratedVariant): void {
    if (this.variantIsCalculating) return;
    this.variantIsCalculating = true;
    const cost = Number(variant.cost_price || 0);
    const margin = Number(variant.profit_margin || 0);
    variant.price = Number((cost * (1 + margin / 100)).toFixed(2));
    this.variantIsCalculating = false;
  }

  // ANCHOR: editing price explicitly → re-derive margin.
  onVariantPriceChange(variant: GeneratedVariant): void {
    if (this.variantIsCalculating) return;
    const cost = Number(variant.cost_price || 0);
    const price = Number(variant.price || 0);
    if (cost > 0) {
      this.variantIsCalculating = true;
      variant.profit_margin = Number(
        (((price - cost) / cost) * 100).toFixed(2),
      );
      this.variantIsCalculating = false;
    }
  }

  getVariantPriceWithTax(variant: GeneratedVariant): number {
    const activePrice =
      variant.is_on_sale && variant.sale_price
        ? Number(variant.sale_price)
        : Number(variant.price || 0);

    const selectedTaxIds =
      this.productForm.get('tax_category_ids')?.value || [];
    let totalTaxRate = 0;
    selectedTaxIds.forEach((id: number) => {
      const taxCat = this.allTaxCategories.find((tc) => tc.id === id);
      if (taxCat) {
        const rawRate = taxCat.rate ?? taxCat.tax_rates?.[0]?.rate ?? 0;
        const rate = parseFloat(String(rawRate));
        totalTaxRate += isNaN(rate) ? 0 : rate;
      }
    });

    return activePrice * (1 + totalTaxRate);
  }

  // --- Variant Image Handling (modal: archivo, URL, cámara, recorte, IA) ---
  openVariantImageModal(idx: number): void {
    this.editingVariantIndex.set(idx);
    this.isVariantImageModalOpen.set(true);
  }

  openVariantImageEditor(idx: number): void {
    const variant = this.generatedVariants[idx];
    if (!variant?.image_url) {
      this.toastService.warning('La variante no tiene imagen para ajustar');
      return;
    }
    this.editingVariantIndex.set(idx);
    this.isVariantImageEditModalOpen.set(true);
  }

  openVariantImageAi(idx: number): void {
    const variant = this.generatedVariants[idx];
    if (!variant?.image_url) {
      this.toastService.warning('La variante no tiene imagen para mejorar');
      return;
    }
    this.pendingVariantCropSourceUrl.set(null);
    this.variantAiModalMode.set('enhance');
    this.editingVariantIndex.set(idx);
    this.isVariantAiModalOpen.set(true);
  }

  openVariantImageAiGenerator(idx?: number): void {
    const targetIdx = idx ?? this.editingVariantIndex();
    if (targetIdx !== null && targetIdx !== undefined) {
      this.editingVariantIndex.set(targetIdx);
    }
    this.pendingVariantCropSourceUrl.set(null);
    this.isVariantImageModalOpen.set(false);
    this.variantAiModalMode.set('generate');
    this.isVariantAiModalOpen.set(true);
  }

  onVariantAiGenerated(newImageUrl: string): void {
    const idx = this.editingVariantIndex();
    if (idx === null) {
      this.isVariantAiModalOpen.set(false);
      this.pendingVariantCropSourceUrl.set(null);
      return;
    }
    const variant = this.generatedVariants[idx];
    if (!variant) {
      this.isVariantAiModalOpen.set(false);
      this.pendingVariantCropSourceUrl.set(null);
      return;
    }
    this.replaceVariantImage(variant, newImageUrl);
    this.generatedVariants = [...this.generatedVariants];
    this.isVariantAiModalOpen.set(false);
    this.pendingVariantCropSourceUrl.set(null);
    this.toastService.success('Imagen generada agregada a la variante');
  }

  onVariantImagesAdded(images: string[]): void {
    const idx = this.editingVariantIndex();
    if (idx === null || !images?.length) {
      this.isVariantImageModalOpen.set(false);
      return;
    }
    const variant = this.generatedVariants[idx];
    if (!variant) {
      this.isVariantImageModalOpen.set(false);
      return;
    }
    this.replaceVariantImage(variant, images[0]);
    this.generatedVariants = [...this.generatedVariants];
    // ⚠️ NO llamar markImagesTouched() aquí.
    // Las imágenes de variantes son independientes de las imágenes principales
    // del producto. Si marcamos imagesTouched, el backend borra TODAS las
    // imágenes de variantes y del producto en su bloque de re-upload.
    this.isVariantImageModalOpen.set(false);
  }

  onVariantImageEdited(image: string): void {
    const idx = this.editingVariantIndex();
    if (idx === null) {
      this.isVariantImageEditModalOpen.set(false);
      return;
    }
    const variant = this.generatedVariants[idx];
    if (!variant) {
      this.isVariantImageEditModalOpen.set(false);
      return;
    }
    this.replaceVariantImage(variant, image);
    this.generatedVariants = [...this.generatedVariants];
    // ⚠️ NO llamar markImagesTouched() aquí (ver onVariantImagesAdded).
    this.isVariantImageEditModalOpen.set(false);
    this.toastService.success('Imagen ajustada correctamente');
  }

  onVariantAiReplace(newImageUrl: string): void {
    const idx = this.editingVariantIndex();
    if (idx === null) {
      this.isVariantAiModalOpen.set(false);
      this.pendingVariantCropSourceUrl.set(null);
      return;
    }
    const variant = this.generatedVariants[idx];
    if (!variant) {
      this.isVariantAiModalOpen.set(false);
      this.pendingVariantCropSourceUrl.set(null);
      return;
    }
    this.replaceVariantImage(variant, newImageUrl);
    this.generatedVariants = [...this.generatedVariants];
    // ⚠️ NO llamar markImagesTouched() aquí (ver onVariantImagesAdded).
    this.isVariantAiModalOpen.set(false);
    this.pendingVariantCropSourceUrl.set(null);
    this.toastService.success('Imagen reemplazada por la versión IA');
  }

  // Una variante solo permite 1 foto, por lo que "conservar ambas" se trata como reemplazo.
  onVariantAiKeep(newImageUrl: string): void {
    this.onVariantAiReplace(newImageUrl);
  }

  openVariantAiEnhanceFromCrop(croppedDataUrl: string): void {
    this.isVariantImageModalOpen.set(false);
    this.isVariantImageEditModalOpen.set(false);
    this.pendingVariantCropSourceUrl.set(croppedDataUrl);
    this.variantAiModalMode.set('enhance');
    this.isVariantAiModalOpen.set(true);
  }

  onVariantAiLeaveOriginal(): void {
    const idx = this.editingVariantIndex();
    const original = this.pendingVariantCropSourceUrl();
    if (idx !== null && original) {
      const variant = this.generatedVariants[idx];
      if (variant) {
        this.replaceVariantImage(variant, original);
        this.generatedVariants = [...this.generatedVariants];
        this.toastService.success('Imagen original agregada a la variante');
      }
    }
    this.pendingVariantCropSourceUrl.set(null);
  }

  /** Pone una foto nueva y recuerda la que tenía, por si la nueva no sube. */
  private replaceVariantImage(variant: GeneratedVariant, image: string): void {
    if (variant.image_url && variant.image_url !== image) {
      variant.previous_images = [variant.image_url, ...(variant.previous_images ?? [])];
    }
    variant.saved_image_id = variant.image_id ?? variant.saved_image_id;
    variant.image_url = image;
    variant.image_file = undefined;
    variant.image_id = undefined;
    this.imageUploads.track(image);
  }

  trackByIndex(index: number): number {
    return index;
  }

  get previewVariantCount(): number {
    const validAttributes = this.variantAttributes.filter(
      (attr) => attr.name && attr.values.length > 0,
    );
    if (validAttributes.length === 0) return 0;
    return validAttributes.reduce(
      (total, attr) => total * attr.values.length,
      1,
    );
  }

  applyBasePriceToAll(): void {
    const basePrice = Number(this.productForm.get('base_price')?.value || 0);
    const baseCost = Number(this.productForm.get('cost_price')?.value || 0);
    const baseMargin = Number(
      this.productForm.get('profit_margin')?.value || 0,
    );
    this.generatedVariants.forEach((v) => {
      v.price = basePrice;
      v.cost_price = baseCost;
      v.profit_margin = baseMargin;
    });
    this.toastService.success(
      `Precio base aplicado a ${this.generatedVariants.length} variantes`,
    );
  }

  applyBaseCostToAll(): void {
    const baseCost = Number(this.productForm.get('cost_price')?.value || 0);
    const baseMargin = Number(
      this.productForm.get('profit_margin')?.value || 0,
    );
    this.generatedVariants.forEach((v) => {
      v.cost_price = baseCost;
      v.profit_margin = baseMargin;
      v.price = Number((baseCost * (1 + baseMargin / 100)).toFixed(2));
    });
    this.toastService.success(
      `Costo base aplicado a ${this.generatedVariants.length} variantes`,
    );
  }

  toggleVariantExpand(idx: number): void {
    this.expandedVariantIndex.update((current) =>
      current === idx ? null : idx,
    );
  }

  async removeVariant(idx: number): Promise<void> {
    const confirmed = await this.dialogService.confirm({
      title: 'Eliminar Variante',
      message: `¿Estás seguro de eliminar la variante "${this.generatedVariants[idx]?.name}"?`,
      confirmText: 'Eliminar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;

    const variant = this.generatedVariants[idx];

    // If the variant exists in DB, delete it via API first
    if (variant.id) {
      try {
        const notice = await this.productsService.deleteProductVariant(variant.id).toPromise();
        this.toastService.success('Variante eliminada correctamente');
        if (notice) this.toastService.warning(notice);
      } catch (err: unknown) {
        // El motivo (existencias, reservas) le dice al usuario qué hacer.
        this.toastService.error(
          extractApiErrorMessage(err) || 'Error al eliminar la variante',
        );
        return; // Don't remove from UI if backend failed
      }
    }

    // Track removed key so generateVariants() won't recreate it on blur
    if (variant.attributes && Object.keys(variant.attributes).length > 0) {
      this.removedVariantKeys.add(
        ProductUtils.getVariantKey(variant.attributes),
      );
    }
    this.generatedVariants.splice(idx, 1);

    // Rebuild variantAttributes from remaining variants so the UI
    // removes attribute values that no longer have any variant.
    this.rebuildAttributesFromVariants();
  }

  private rebuildAttributesFromVariants(): void {
    if (this.generatedVariants.length === 0) {
      this.variantAttributes = [];
      return;
    }

    const attributeMap = new Map<string, Set<string>>();
    for (const v of this.generatedVariants) {
      if (v.attributes) {
        for (const [key, value] of Object.entries(v.attributes)) {
          if (!attributeMap.has(key)) attributeMap.set(key, new Set());
          attributeMap.get(key)!.add(String(value));
        }
      }
    }
    this.variantAttributes = Array.from(attributeMap.entries()).map(
      ([name, values]) => ({ name, values: Array.from(values) }),
    );
  }

  async removeVariantImage(idx: number): Promise<void> {
    const variant = this.generatedVariants[idx];

    // If the image exists in DB, delete it via API (also removes from S3)
    if (variant.image_id) {
      try {
        await this.productsService
          .deleteProductImage(variant.image_id)
          .toPromise();
      } catch (err: any) {
        console.error('Error deleting variant image:', err);
        this.toastService.error('Error al eliminar la imagen de variante');
        return;
      }
    }

    this.generatedVariants[idx].image_url = undefined;
    this.generatedVariants[idx].image_file = undefined;
    this.generatedVariants[idx].image_id = undefined;
    this.generatedVariants[idx].previous_images = undefined;
    this.generatedVariants[idx].saved_image_id = undefined;
  }

  // ... (Copy basic handlers from Modal: ImageUrl, FileSelect, etc.) ...
  onCategoryCreated(category: ProductCategory): void {
    this.loadCategories();
    // Add to current selection
    const currentIds = this.productForm.get('category_ids')?.value || [];
    if (category && category.id) {
      this.productForm.patchValue({
        category_ids: [...currentIds, category.id],
      });
    }
    this.isCategoryCreateOpen = false;
  }

  onBrandCreated(brand: Brand): void {
    this.loadBrands();
    if (brand && brand.id) {
      this.productForm.patchValue({ brand_ids: [brand.id] });
    }
    this.isBrandCreateOpen = false;
  }

  /** Impuesto sugerido por la categoría fiscal; `null` = creación libre. */
  readonly taxPrefill = signal<TaxPrefill | null>(null);

  openTaxCreate(prefill: TaxPrefill | null): void {
    this.taxPrefill.set(prefill);
    this.isTaxCategoryCreateOpen = true;
  }

  onTaxCategoryCreated(taxCategory: TaxCategory): void {
    this.loadTaxCategories();
    // Add to current selection
    const currentIds = this.productForm.get('tax_category_ids')?.value || [];
    if (taxCategory && taxCategory.id) {
      this.productForm.patchValue({
        tax_category_ids: this.taxPrefill()
          ? withCreatedTax(currentIds, taxCategory, this.taxCategoriesSig())
          : [...currentIds, taxCategory.id],
      });
    }
    // Keep modal open for creating another
  }

  /** Stock total en inventario (disponible + reservado) */
  get totalStockOnHand(): number {
    return (this.product?.stock_levels || []).reduce(
      (sum, sl: any) =>
        sum + (sl.quantity_available || 0) + (sl.quantity_reserved || 0),
      0,
    );
  }

  /** Stock disponible para venta */
  get totalStockAvailable(): number {
    return (this.product?.stock_levels || []).reduce(
      (sum, sl: any) => sum + (sl.quantity_available || 0),
      0,
    );
  }

  /** Stock reservado en órdenes pendientes */
  get totalStockReserved(): number {
    return (this.product?.stock_levels || []).reduce(
      (sum, sl: any) => sum + (sl.quantity_reserved || 0),
      0,
    );
  }

  /**
   * QUI-575 — número del indicador «Reservado»: el mismo total del read model
   * que muestran la mini sección y el modal de reservas; mientras carga o si
   * falla, cae al total de stock_levels.
   */
  get reservedIndicatorTotal(): number {
    return resolveReservedIndicator(
      this.reservationsReadTotal(),
      this.totalStockReserved,
    );
  }

  /** Ubicaciones con stock activo (al menos 1 unidad) */
  get activeLocationCount(): number {
    return (this.product?.stock_levels || []).filter(
      (sl: any) =>
        (sl.quantity_available || 0) + (sl.quantity_reserved || 0) > 0,
    ).length;
  }

  /** Total de ubicaciones asignadas */
  get warehouseCount(): number {
    return (this.product?.stock_levels || []).length;
  }

  // ===== Modelo B: vista por unidades selladas en el panel de inventario =====
  /** True si el producto es insumo con capacidad por unidad (factor > 0). */
  get isIngredientStock(): boolean {
    const factor = Number((this.product as any)?.purchase_to_stock_factor);
    return !!(this.product as any)?.is_ingredient && factor > 0;
  }
  /** Capacidad (volumen) por unidad sellada, ej. 1000 ml. */
  private get stockCapacity(): number {
    return Number((this.product as any)?.purchase_to_stock_factor) || 1;
  }
  /**
   * Etiqueta de la unidad mínima de stock (ml, g, ...). Se resuelve desde el
   * catálogo UoM (`uomOptions()`) por `stock_uom_id` del producto — mismo
   * patrón que `unitCapacity`. Lee la señal `uomOptions()` así que reacciona
   * cuando el catálogo resuelve. Fallback al legacy `stock_unit` (casi siempre
   * vacío) solo si el catálogo no resuelve el id. Alimenta los 3 bloques del
   * "Desglose del insumo" (volumen abierto / capacidad / volumen total); los
   * envases sellados se etiquetan aparte en "und".
   */
  get stockUnitLabel(): string {
    const stockId = Number((this.product as any)?.stock_uom_id ?? 0);
    if (stockId) {
      const code = this.uomOptions().find((u) => u.id === stockId)?.code;
      if (code) return code;
    }
    return ((this.product as any)?.stock_unit as string) || '';
  }
  /**
   * "En inventario" mostrado: unidades selladas (floor(total/capacidad)) para
   * insumos; el total crudo para retail. `totalStockOnHand` permanece en la
   * unidad mínima para reservas/ajustes.
   */
  get displayStockOnHand(): number {
    return this.isIngredientStock
      ? Math.floor(this.totalStockOnHand / this.stockCapacity)
      : this.totalStockOnHand;
  }
  /** "Disponible" mostrado: unidades selladas para insumos; raw para retail. */
  get displayStockAvailable(): number {
    return this.isIngredientStock
      ? Math.floor(this.totalStockAvailable / this.stockCapacity)
      : this.totalStockAvailable;
  }

  /**
   * Volumen restante en el envase actualmente abierto, en unidad mínima
   * (ej. 680 ml de un envase de 1000 ml). Espeja el backend
   * `deriveUoMSplit` → `qty % capacidad`. 0 para retail o sin envase abierto.
   */
  get stockOpenRemaining(): number {
    return this.isIngredientStock
      ? this.totalStockOnHand % this.stockCapacity
      : 0;
  }

  /** Capacidad (volumen) por envase sellado, ej. 1000 ml. Público para display. */
  get stockUnitCapacity(): number {
    return this.isIngredientStock ? this.stockCapacity : 0;
  }

  /** Unidades selladas en una bodega concreta (modal de detalle por ubicación). */
  slSealedUnits(sl: any): number {
    const qty = Number(sl?.quantity_on_hand ?? 0);
    return this.isIngredientStock ? Math.floor(qty / this.stockCapacity) : qty;
  }

  /** Volumen abierto en una bodega concreta (modal de detalle por ubicación). */
  slOpenRemaining(sl: any): number {
    return this.isIngredientStock
      ? Number(sl?.quantity_on_hand ?? 0) % this.stockCapacity
      : 0;
  }

  isStockLevelLowStock(stockLevel: any): boolean {
    return (
      Number(stockLevel?.quantity_available ?? 0) <=
      this.getStockLevelLowStockThreshold(stockLevel)
    );
  }

  getStockLevelLowStockThreshold(stockLevel: any): number {
    const stockLevelThreshold = Number(stockLevel?.reorder_point);
    if (Number.isFinite(stockLevelThreshold) && stockLevelThreshold > 0) {
      return stockLevelThreshold;
    }

    const productThreshold = [
      this.product?.reorder_point,
      this.product?.min_stock_level,
    ]
      .map((value) => Number(value))
      .find((value) => Number.isFinite(value) && value > 0);

    if (productThreshold !== undefined) {
      return productThreshold;
    }

    const configuredThreshold = Number(this.product?.low_stock_threshold);
    return Number.isFinite(configuredThreshold) && configuredThreshold >= 0
      ? configuredThreshold
      : 10;
  }

  isExpired(date: Date | string): boolean {
    if (!date) return false;
    const expiryDate = new Date(date);
    const today = new Date();
    return expiryDate < today;
  }

  /** QUI-575 — a release from the reservations modal refreshes the stock numbers. */
  onReservationsChanged(): void {
    if (this.productId) this.loadProduct(this.productId);
  }

  /**
   * QUI-575 (decisión 12C) — «Liberar»/«Limpiar» del indicador y el CTA de
   * requisitos usan el mismo «Liberar todas» del panel de reservas: solo
   * libera las reservas de ventas, con su confirmación y su explicación.
   * Si el detalle no cargó, el panel muestra el error real y reintenta la
   * carga (QUI-575 ronda 2, P2).
   */
  releaseReservations(): void {
    void this.reservationsPanel()?.releaseAll();
  }

  private refreshImageList(): void {
    this.imageListVersion.update((version) => version + 1);
  }

  private markImagesTouched(): void {
    this.imageUploads.track(...this.imageUrls);
    this.imagesTouched.set(true);
    this.refreshImageList();
  }

  triggerFileUpload(): void {
    this.openImageSourceModal();
  }

  openImageSourceModal(): void {
    if (this.imageUrls.length >= 5) {
      this.toastService.warning('Límite de 5 imágenes alcanzado');
      return;
    }
    this.imageModalMode.set('add');
    this.imageEditSourceUrl.set(null);
    this.editingImageIndex.set(null);
    this.isImageSourceModalOpen.set(true);
  }

  onProductImageModalOpenChange(open: boolean): void {
    this.isImageSourceModalOpen.set(open);
    if (!open && this.pendingImagesScroll) {
      this.pendingImagesScroll = false;
      const el = document.querySelector('#product-images-mobile') as HTMLElement | null;
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el?.focus?.({ preventScroll: true });
    }
  }

  openImageEditor(index = this.activeImageIndex): void {
    const sourceUrl = this.imageUrls[index];
    if (!sourceUrl) {
      this.toastService.warning('Selecciona una imagen para editar');
      return;
    }

    this.imageModalMode.set('edit');
    this.imageEditSourceUrl.set(sourceUrl);
    this.editingImageIndex.set(index);
    this.isImageSourceModalOpen.set(true);
  }

  openImageAiEnhancer(index = this.activeImageIndex): void {
    const sourceUrl = this.imageUrls[index];
    if (!sourceUrl) {
      this.toastService.warning('Selecciona una imagen para mejorar con IA');
      return;
    }

    this.pendingCropSourceUrl.set(null);
    this.aiModalMode.set('enhance');
    this.aiEnhanceImageUrl.set(sourceUrl);
    this.aiEnhanceImageIndex.set(index);
    this.isImageAiEnhanceModalOpen.set(true);
  }

  openProductImageAiGenerator(): void {
    if (this.imageUrls.length >= 5) {
      this.toastService.warning('Límite de 5 imágenes alcanzado');
      return;
    }
    this.pendingCropSourceUrl.set(null);
    this.isImageSourceModalOpen.set(false);
    this.aiModalMode.set('generate');
    this.aiEnhanceImageUrl.set(null);
    this.aiEnhanceImageIndex.set(null);
    this.isImageAiEnhanceModalOpen.set(true);
  }

  openAiEnhanceFromCrop(croppedDataUrl: string): void {
    const isEditMode = this.imageModalMode() === 'edit';
    const currentIndex = this.editingImageIndex();

    this.isImageSourceModalOpen.set(false);
    this.aiModalMode.set('enhance');
    this.aiEnhanceImageUrl.set(croppedDataUrl);

    if (isEditMode && currentIndex !== null) {
      this.pendingCropSourceUrl.set(null);
      this.aiEnhanceImageIndex.set(currentIndex);
    } else {
      this.pendingCropSourceUrl.set(croppedDataUrl);
      this.aiEnhanceImageIndex.set(null);
    }

    this.isImageAiEnhanceModalOpen.set(true);
  }

  onAiImageGenerated(dataUrl: string): void {
    if (this.imageUrls.length >= 5) {
      this.toastService.warning('Límite de 5 imágenes alcanzado');
      return;
    }
    this.imageUrls.push(dataUrl);
    this.imageIds.push(null);
    this.activeImageIndex = this.imageUrls.length - 1;
    this.markImagesTouched();
    this.toastService.success('Imagen generada con IA agregada');
    this.pendingCropSourceUrl.set(null);
  }

  onImagesFromModal(urls: string[]): void {
    if (!urls?.length) return;
    const remaining = Math.max(0, 5 - this.imageUrls.length);
    const toAdd = urls.slice(0, remaining);
    for (const dataUrl of toAdd) {
      this.imageUrls.push(dataUrl);
      this.imageIds.push(null);
    }
    if (this.imageUrls.length === toAdd.length) {
      this.activeImageIndex = 0;
    }
    if (toAdd.length > 0) {
      this.markImagesTouched();
    }
    if (toAdd.length > 0) {
      this.toastService.success(`${toAdd.length} imagen(es) agregada(s)`);
    }
    if (urls.length > toAdd.length) {
      this.toastService.warning(
        `Se omitieron ${urls.length - toAdd.length} imagen(es) por el límite de 5`,
      );
    }
  }

  /** Cambia una foto y recuerda la que tenía, por si la nueva no sube. */
  private replaceImage(index: number, dataUrl: string): void {
    const current = this.imageUrls[index];
    if (current !== dataUrl) {
      this.replacedImages[index] = [current, ...(this.replacedImages[index] ?? [])];
    }
    this.imageUrls[index] = dataUrl;
    this.imageIds[index] = null;
    this.activeImageIndex = index;
  }

  private onPhotoAttached(photo: AttachedPhoto): void {
    if (photo.productId !== this.productId) return;
    this.attachedPhotos.push(photo);
    this.showAttachedPhoto(photo);
  }

  /**
   * Pone en pantalla la foto que «Reintentar» ya guardó, sin tocar lo demás del
   * formulario ni marcar las fotos como cambiadas.
   */
  private showAttachedPhoto({ image, is_main, replaced, variant }: AttachedPhoto): void {
    const isReplaced = (other: string | undefined) =>
      !!other && !!replaced && isSamePhoto(other, replaced);
    const swap = (previous: string[] = []) =>
      previous.map((other) => (isReplaced(other) ? image : other));

    if (variant) {
      this.generatedVariants = this.generatedVariants.map((v) => {
        if (v.id !== variant.id) return v;
        // Ya eligió otra foto para esta variante: esa manda y la nueva queda de respaldo.
        if (v.image_url?.startsWith('data:')) {
          const previous = swap(v.previous_images);
          return {
            ...v,
            previous_images: previous.includes(image) ? previous : [...previous, image],
            saved_image_id: variant.image_id,
          };
        }
        return { ...v, image_url: image, image_id: variant.image_id };
      });
    }

    const index = this.imageUrls.findIndex(isReplaced);
    if (index >= 0) {
      this.imageUrls[index] = image;
      this.imageIds[index] = variant?.image_id ?? null;
    } else if (this.replacedImages.some((previous) => previous?.some(isReplaced))) {
      // Ya la cambió otra vez aquí: su cambio manda y la nueva queda de respaldo.
      this.replacedImages = this.replacedImages.map((previous) => previous && swap(previous));
    } else if (!variant && !this.imageUrls.some((other) => isSamePhoto(other, image))) {
      this.imageUrls.push(image);
      this.imageIds.push(null);
      if (is_main && !replaced) this.mainImageIndex = this.imageUrls.length - 1;
    }
    this.refreshImageList();
  }

  onImageEdited(dataUrl: string): void {
    const index = this.editingImageIndex();
    if (index === null || !this.imageUrls[index]) return;

    this.replaceImage(index, dataUrl);
    this.markImagesTouched();
    this.toastService.success('Imagen ajustada correctamente');
  }

  onAiImageLeaveOriginal(): void {
    const index = this.aiEnhanceImageIndex();
    if (index === null) {
      const original = this.pendingCropSourceUrl();
      if (original) {
        if (this.imageUrls.length >= 5) {
          this.toastService.warning('Límite de 5 imágenes alcanzado');
          return;
        }
        this.imageUrls.push(original);
        this.imageIds.push(null);
        this.activeImageIndex = this.imageUrls.length - 1;
        this.markImagesTouched();
        this.toastService.success('Imagen original agregada al producto');
      }
    }
    this.pendingCropSourceUrl.set(null);
  }

  onAiImageReplace(dataUrl: string): void {
    const index = this.aiEnhanceImageIndex();
    if (index !== null && this.imageUrls[index]) {
      this.replaceImage(index, dataUrl);
      this.markImagesTouched();
      this.toastService.success('Imagen reemplazada por la versión IA');
    } else {
      if (this.imageUrls.length >= 5) {
        this.toastService.warning('Límite de 5 imágenes alcanzado');
        return;
      }
      this.imageUrls.push(dataUrl);
      this.imageIds.push(null);
      this.activeImageIndex = this.imageUrls.length - 1;
      this.markImagesTouched();
      this.toastService.success('Imagen mejorada con IA agregada al producto');
    }
    this.pendingCropSourceUrl.set(null);
  }

  onAiImageKeepBoth(dataUrl: string): void {
    const index = this.aiEnhanceImageIndex();
    if (index !== null) {
      if (this.imageUrls.length >= 5) {
        this.toastService.warning('Límite de 5 imágenes alcanzado');
        return;
      }

      this.imageUrls.push(dataUrl);
      this.imageIds.push(null);
      this.activeImageIndex = this.imageUrls.length - 1;
      this.markImagesTouched();
      this.toastService.success('Versión IA agregada como nueva imagen');
    } else {
      const original = this.pendingCropSourceUrl();
      let added = 0;
      if (original && this.imageUrls.length < 5) {
        this.imageUrls.push(original);
        this.imageIds.push(null);
        added++;
      }
      if (this.imageUrls.length < 5) {
        this.imageUrls.push(dataUrl);
        this.imageIds.push(null);
        added++;
      }
      if (added > 0) {
        this.activeImageIndex = this.imageUrls.length - 1;
        this.markImagesTouched();
        this.toastService.success(
          `${added} imagen(es) agregada(s) (original e IA)`,
        );
      }
    }
    this.pendingCropSourceUrl.set(null);
  }

  async onFileSelect(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const files = input.files;
    if (!files) return;

    const filesArray = Array.from(files);
    const remainingSlots = 5 - this.imageUrls.length;

    if (remainingSlots <= 0) {
      this.toastService.warning('Límite de 5 imágenes alcanzado');
      input.value = '';
      return;
    }

    const filesToProcess = filesArray
      .slice(0, remainingSlots)
      .filter((file) => file.type.startsWith('image/'));

    if (filesToProcess.length === 0) {
      this.toastService.warning(
        'Por favor selecciona archivos de imagen válidos',
      );
      input.value = '';
      return;
    }

    this.isLoadingImages.set(true);
    this.loadingProgress.set(0);

    let successCount = 0;
    try {
      for (let i = 0; i < filesToProcess.length; i++) {
        const file = filesToProcess[i];
        try {
          const dataUrl = await this.readFileAsDataURL(file);
          this.imageUrls.push(dataUrl);
          this.imageIds.push(null);
          this.markImagesTouched();
          successCount++;
        } catch (err) {
          this.toastService.error(`Error al cargar la imagen: ${file.name}`);
        }
        this.loadingProgress.set(
          Math.round(((i + 1) / filesToProcess.length) * 100),
        );
      }
      if (this.imageUrls.length === 1) {
        this.activeImageIndex = 0;
      }
      if (successCount > 0) {
        this.toastService.success(
          `${successCount} imagen(es) cargada(s) correctamente`,
        );
      }
    } finally {
      this.isLoadingImages.set(false);
      this.loadingProgress.set(0);
      input.value = '';
    }
  }

  private readFileAsDataURL(file: File, timeoutMs = 30_000): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      const timer = setTimeout(() => {
        reader.abort();
        reject(new Error(`Timeout leyendo ${file.name}`));
      }, timeoutMs);

      reader.onload = (e) => {
        clearTimeout(timer);
        const result = e.target?.result;
        if (typeof result === 'string') {
          resolve(result);
        } else {
          reject(new Error(`Resultado inválido leyendo ${file.name}`));
        }
      };
      reader.onerror = () => {
        clearTimeout(timer);
        reject(reader.error ?? new Error(`Error leyendo ${file.name}`));
      };
      reader.onabort = () => {
        clearTimeout(timer);
        reject(new Error(`Lectura abortada: ${file.name}`));
      };
      reader.readAsDataURL(file);
    });
  }

  removeImage(index: number): void {
    this.imageUrls.splice(index, 1);
    this.imageIds.splice(index, 1);
    this.replacedImages.splice(index, 1);
    this.markImagesTouched();

    if (this.imageUrls.length === 0) {
      this.mainImageIndex = 0;
      this.activeImageIndex = 0;
      return;
    }

    if (index < this.mainImageIndex) {
      this.mainImageIndex--;
    } else if (index === this.mainImageIndex) {
      this.mainImageIndex = Math.min(index, this.imageUrls.length - 1);
    }

    if (index < this.activeImageIndex) {
      this.activeImageIndex--;
    } else if (index === this.activeImageIndex) {
      this.activeImageIndex = Math.min(index, this.imageUrls.length - 1);
    }

    this.mainImageIndex = Math.max(
      0,
      Math.min(this.mainImageIndex, this.imageUrls.length - 1),
    );
    this.activeImageIndex = Math.max(
      0,
      Math.min(this.activeImageIndex, this.imageUrls.length - 1),
    );
  }

  setActiveImage(index: number): void {
    this.activeImageIndex = index;
  }

  setMainImage(index: number): void {
    this.mainImageIndex = index;
    this.activeImageIndex = index;
    this.markImagesTouched();
  }

  nextImage(): void {
    if (this.imageUrls.length === 0) return;
    this.activeImageIndex = (this.activeImageIndex + 1) % this.imageUrls.length;
  }

  prevImage(): void {
    if (this.imageUrls.length === 0) return;
    this.activeImageIndex =
      (this.activeImageIndex - 1 + this.imageUrls.length) %
      this.imageUrls.length;
  }

  onImageError(event: Event): void {
    const img = event.target as HTMLImageElement;
    img.src =
      'data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMjQiIGhlaWdodD0iMjQiIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj4KPHJlY3Qgd2lkdGg9IjI0IiBoZWlnaHQ9IjI0IiBmaWxsPSIjRjRNEY2Ii8+CjxwYXRoIGQ9Ik0xMiA2VjEwTDEwIDhMMTIgNlpNMTIgNlYxMEwxNCA4TDEyIDZaIiBmaWxsPSIjOUNBM0FGIi8+Cjwvc3ZnPgo=';
  }

  private isValidUrl(string: string): boolean {
    try {
      new URL(string);
      return true;
    } catch (_) {
      return false;
    }
  }

  onHeaderAction(actionId: string): void {
    if (actionId === 'photos') {
      this.pendingImagesScroll =
        this.imageUrls.length < 5 &&
        window.matchMedia('(max-width: 1023.98px)').matches;
      this.openImageSourceModal();
    } else if (actionId === 'save') this.onSubmit();
  }

  preventNativeFormSubmit(event: SubmitEvent): void {
    event.preventDefault();
  }

  preventImplicitEnterSubmit(event: Event): void {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;

    const submitSafeTypes = new Set([
      'button',
      'checkbox',
      'file',
      'radio',
      'reset',
      'submit',
    ]);
    if (submitSafeTypes.has(target.type)) return;

    event.preventDefault();
  }

  /**
   * Recolecta en UNA sola pasada TODOS los requisitos pendientes que impiden
   * guardar el producto: errores de FormControl, errores a nivel de formulario,
   * reglas de variantes y stock reservado. Devuelve [] cuando todo está OK.
   * Es un colector puro: no dispara toasts ni efectos colaterales — lo consume
   * el modal de requisitos.
   */
  /**
   * QUI-1122: a typed variant duration must be a whole number >= 1; empty means the
   * variant uses the service duration («Igual al servicio»). 0 or 1,5 blocks the save.
   */
  private variantDurationRequirement(): SaveRequirement | null {
    if (!this.isDurationVisible()) return null;
    const invalid = this.generatedVariants.find((v) => variantDurationError(v.duration_amount));
    if (!invalid) return null;
    return {
      id: 'variant-duration-invalid',
      label: 'Duración de variante inválida',
      reason: `${DURATION_INTEGER_MESSAGE} (variante «${invalid.name || invalid.sku}»). Déjala vacía para usar la duración del servicio.`,
      severity: 'required',
      action: { label: 'Configurar variantes', kind: 'scroll', target: 'variants' },
    };
  }

  /**
   * QUI-432: el editor de productos incluidos aplica a combos sin variantes
   * fuera de restaurante. En restaurante los componentes siguen viniendo de
   * Recetas (cocina, permisos `store:recipes:*`): nada cambia allí.
   */
  /**
   * QUI-432: fuera de restaurante, marcar «combo» apaga «Controlar inventario»
   * (su stock son sus productos incluidos) y desmarcarlo lo devuelve como
   * estaba. Solo ante un cambio del usuario (control `dirty`): cargar un combo
   * existente con `patchValue` nunca toca su inventario.
   */
  syncComboInventoryTracking(isCombo: boolean): void {
    if (this.isRestaurant() || !this.productForm.get('is_combo')?.dirty) return;
    const trackInventory = this.productForm.get('track_inventory');
    if (isCombo) {
      this.trackInventoryBeforeCombo = trackInventory?.value !== false;
      trackInventory?.setValue(false);
    } else if (this.trackInventoryBeforeCombo !== null) {
      trackInventory?.setValue(this.trackInventoryBeforeCombo);
      this.trackInventoryBeforeCombo = null;
    }
  }

  usesComboEditor(formValue: { is_combo?: boolean; is_ingredient?: boolean }): boolean {
    return (
      !!formValue.is_combo &&
      !formValue.is_ingredient &&
      !this.hasVariants &&
      !this.isRestaurant()
    );
  }

  /**
   * QUI-432: combo guardado sin productos incluidos que el usuario no activó
   * ni editó en esta sesión. Guardar otro campo no debe obligar a armarlo.
   */
  private isUntouchedLegacyCombo(): boolean {
    return (
      this.isEditMode() &&
      this.comboItemsSnapshot === '[]' &&
      this.comboItems().length === 0 &&
      !this.productForm.get('is_combo')?.dirty
    );
  }

  private comboItemsKey(rows: ComboItemRow[]): string {
    return JSON.stringify(rows.map((row) => [row.product_id, Number(row.quantity)]));
  }

  /**
   * QUI-432: `combo_items` viaja al crear un combo y, al editar, solo si sus
   * productos cambiaron (así guardar otro campo nunca reescribe la receta).
   */
  private comboItemsPayload(formValue: {
    is_combo?: boolean;
    is_ingredient?: boolean;
  }): { combo_items?: Array<{ product_id: number; quantity: number }> } {
    if (!this.usesComboEditor(formValue)) return {};
    const rows = this.comboItems();
    if (this.isEditMode() && this.comboItemsKey(rows) === this.comboItemsSnapshot) {
      return {};
    }
    return {
      combo_items: rows.map((row) => ({
        product_id: Number(row.product_id),
        quantity: Number(row.quantity),
      })),
    };
  }

  private collectSaveRequirements(): SaveRequirement[] {
    const requirements: SaveRequirement[] = [];
    const form = this.productForm;

    const FIELD_LABELS: { [controlName: string]: string } = {
      name: 'Nombre del producto',
      slug: 'Slug (URL)',
      description: 'Descripción',
      cost_price: 'Costo',
      profit_margin: 'Margen de ganancia',
      base_price: 'Precio base',
      sale_price: 'Precio de oferta',
      sku: 'SKU',
      barcode: 'Código de barras',
      scale_code: 'Código de balanza',
      stock_quantity: 'Stock',
      weight: 'Peso',
      dimensions: 'Dimensiones',
      tax_category_ids: 'Impuestos',
      fiscal_category_code: 'Categoría fiscal',
      iva_excluded: 'Excluido de IVA',
      category_ids: 'Categorías',
      brand_ids: 'Marcas',
      stock_uom_id: 'Unidad de stock',
      purchase_uom_id: 'Unidad de compra',
      service_duration_minutes: 'Duración del servicio',
      service_modality: 'Modalidad del servicio',
      service_pricing_type: 'Tipo de precio del servicio',
      plan_duration_days: 'Duración del plan (días)',
      plan_duration_nights: 'Noches del plan',
      service_arrival_time: 'Hora de llegada',
      plan_min_pax: 'Mínimo de personas del plan',
      plan_max_pax: 'Máximo de personas del plan',
      service_instructions: 'Instrucciones del servicio',
      preparation_time_minutes: 'Tiempo de preparación',
      kds_id: 'Estación de preparación',
      kds_delivery: 'Entrega por KDS',
      paper_delivery: 'Incluir en la comanda',
    };

    // (a) Errores de FormControl ------------------------------------------
    const nameErrors = form.get('name')?.errors;
    if (nameErrors) {
      if (nameErrors['required'] || nameErrors['blank']) {
        requirements.push({
          id: 'name',
          label: 'Nombre del producto',
          reason:
            'Escribe un nombre válido; no puede estar vacío ni contener solo espacios.',
          severity: 'required',
          action: { label: 'Ir al nombre', kind: 'focus', target: 'name' },
        });
      } else if (nameErrors['tooShort']) {
        requirements.push({
          id: 'name',
          label: 'Nombre del producto',
          reason: 'El nombre es demasiado corto (mínimo 2 caracteres).',
          severity: 'required',
          action: { label: 'Ir al nombre', kind: 'focus', target: 'name' },
        });
      } else if (nameErrors['maxlength']) {
        requirements.push({
          id: 'name',
          label: 'Nombre del producto',
          reason: 'El nombre es demasiado largo (máximo 255 caracteres).',
          severity: 'required',
          action: { label: 'Ir al nombre', kind: 'focus', target: 'name' },
        });
      }
    }

    const basePriceErrors = form.get('base_price')?.errors;
    if (
      basePriceErrors &&
      (basePriceErrors['required'] || basePriceErrors['min'])
    ) {
      requirements.push({
        id: 'base_price',
        label: 'Precio base',
        reason: 'Indica un precio base válido (mayor o igual a 0).',
        severity: 'required',
        action: {
          label: 'Ir al precio base',
          kind: 'focus',
          target: 'base_price',
        },
      });
    }

    if (this.productionSiteMissing()) {
      requirements.push({
        id: 'production_site',
        label: 'Dónde se produce',
        reason:
          'La tienda es restaurante y manufactura: elige si este producto se produce en Cocina o en Planta.',
        severity: 'required',
        action: { label: 'Elegir dónde se produce', kind: 'focus', target: 'production_site' },
      });
    }

    // Errores a nivel de formulario (cross-field).
    const formErrors = form.errors ?? {};
    if (formErrors['saleLessThanBase']) {
      requirements.push({
        id: 'saleLessThanBase',
        label: 'Precio de oferta',
        reason: 'El precio de oferta debe ser menor al precio base.',
        severity: 'required',
        action: {
          label: 'Ir al precio de oferta',
          kind: 'focus',
          target: 'sale_price',
        },
      });
    }
    // La clave real que produce uomDimensionMatchValidator es `uomDimensionMismatch`.
    if (formErrors['uomDimensionMismatch']) {
      requirements.push({
        id: 'uomDimensionMismatch',
        label: 'Unidades de medida',
        reason:
          'Las unidades de compra y de stock deben ser de la misma dimensión.',
        severity: 'required',
        action: {
          label: 'Revisar unidades de medida',
          kind: 'scroll',
          target: 'stock_uom_id',
        },
      });
    }

    // Cualquier otro control inválido no cubierto arriba (min/maxLength, etc.).
    const handledControls = new Set(['name', 'base_price']);
    Object.keys(form.controls).forEach((controlName) => {
      if (handledControls.has(controlName)) return;
      // QUI-1122 P3-3: the duration is only validated while its block is on screen.
      if (controlName === 'service_duration_minutes' && !this.isDurationVisible()) return;
      const control = form.get(controlName);
      if (control && control.invalid) {
        requirements.push({
          id: `field:${controlName}`,
          label: FIELD_LABELS[controlName] ?? 'Un campo del formulario',
          reason:
            controlName === 'service_duration_minutes'
              ? `${DURATION_INTEGER_MESSAGE}.`
              : 'Este campo tiene un valor inválido. Revísalo antes de guardar.',
          severity: 'required',
          action: { label: 'Ir al campo', kind: 'focus', target: controlName },
        });
      }
    });

    // (a.1) Plan / paquete: coherencia entre días, noches y personas ------------
    // QUI-1162: sin reserva previa la sección no se muestra; no se exige lo que no se ve.
    if (this.isPackageService() && this.serviceAgenda().packagePlan) {
      const planDays = this.packageDays();
      const planNights = this.numOrNull(form.get('plan_duration_nights')?.value);
      const planMin = this.numOrNull(form.get('plan_min_pax')?.value);
      const planMax = this.numOrNull(form.get('plan_max_pax')?.value);
      const planIssue =
        planNights != null && planDays != null && planNights > planDays
          ? { id: 'plan_duration_nights', reason: 'Las noches no pueden superar los días del plan.' }
          : planMin != null && planMax != null && planMin > planMax
            ? { id: 'plan_min_pax', reason: 'El mínimo de personas no puede superar al máximo.' }
            : null;
      if (planIssue) {
        requirements.push({
          id: `plan:${planIssue.id}`,
          label: 'Plan / paquete',
          reason: planIssue.reason,
          severity: 'required',
          action: { label: 'Ir al campo', kind: 'focus', target: planIssue.id },
        });
      }
    }

    // (b) Validaciones de variantes (trasladadas fielmente desde onSubmit) --
    if (this.hasVariants) {
      // (3.1) Un producto con variantes activas necesita SKU propio.
      const productSku = String(this.productForm.get('sku')?.value ?? '').trim();
      if (!productSku) {
        requirements.push({
          id: 'product-sku-required',
          label: 'Falta el SKU del producto',
          reason:
            'El producto necesita un SKU configurado antes de activar variantes. Asigna un SKU al producto.',
          severity: 'required',
          action: { label: 'Ir al SKU', kind: 'focus', target: 'sku' },
        });
      }

      // (3.2) Código de barras repetido entre el producto y sus variantes.
      // El nombre del campo en GeneratedVariant es `barcode`.
      const allBarcodes = [
        String(this.productForm.get('barcode')?.value ?? '').trim(),
        ...this.generatedVariants.map((v) => String(v.barcode ?? '').trim()),
      ].filter((code) => code.length > 0);
      const seenBarcodes = new Set<string>();
      const hasDuplicateBarcode = allBarcodes.some((code) => {
        if (seenBarcodes.has(code)) return true;
        seenBarcodes.add(code);
        return false;
      });
      if (hasDuplicateBarcode) {
        requirements.push({
          id: 'barcode-duplicate',
          label: 'Código de barras duplicado',
          reason:
            'Hay un código de barras repetido entre el producto y sus variantes. Cada código de barras debe ser único.',
          severity: 'required',
          action: {
            label: 'Ir a variantes',
            kind: 'scroll',
            target: 'variants',
          },
        });
      }

      if (this.generatedVariants.length === 0) {
        requirements.push({
          id: 'variants-required',
          label: 'Variantes requeridas',
          reason:
            'Debes crear al menos una variante. Agrega atributos con valores para generar variantes automáticamente.',
          severity: 'required',
          action: {
            label: 'Configurar variantes',
            kind: 'scroll',
            target: 'variants',
          },
        });
      }

      if (this.hasDuplicateSkus) {
        requirements.push({
          id: 'duplicate-skus',
          label: 'SKUs duplicados',
          reason:
            'Hay SKUs duplicados entre las variantes. Cada variante debe tener un SKU único.',
          severity: 'required',
          action: {
            label: 'Configurar variantes',
            kind: 'scroll',
            target: 'variants',
          },
        });
      }

      const emptySkuVariants = this.generatedVariants.filter(
        (v) => !v.sku || v.sku.trim() === '',
      );
      if (emptySkuVariants.length > 0) {
        requirements.push({
          id: 'variant-sku-required',
          label: 'SKU de variante requerido',
          reason: `${emptySkuVariants.length} variante(s) no tienen SKU configurado. Cada variante necesita un SKU único.`,
          severity: 'required',
          action: {
            label: 'Configurar variantes',
            kind: 'scroll',
            target: 'variants',
          },
        });
      }

      requirements.push(
        ...getVariantStockRequirements({
          isEditMode: this.isEditMode(),
          originalHadVariants: this.originalHadVariants(),
          baselineStock: this.originalBaseStock(),
          trackInventory: !!this.productForm.get('track_inventory')?.value,
          stockTransferMode: this.stockTransferMode,
          totalVariantStock: this.totalVariantStock,
        }),
      );

      const invalidSaleVariant = this.generatedVariants.find((v) => {
        if (!v.is_on_sale) return false;
        const salePrice = Number(v.sale_price || 0);
        const regularPrice = Number(v.price || 0);
        return salePrice <= 0 || salePrice >= regularPrice;
      });
      const durationRequirement = this.variantDurationRequirement();
      if (durationRequirement) requirements.push(durationRequirement);

      if (invalidSaleVariant) {
        requirements.push({
          id: 'variant-sale-invalid',
          label: 'Precio de oferta de variante inválido',
          reason: `La oferta de la variante ${invalidSaleVariant.sku} debe ser mayor a 0 y menor que su precio regular.`,
          severity: 'required',
          action: {
            label: 'Configurar variantes',
            kind: 'scroll',
            target: 'variants',
          },
        });
      }
    }

    // QUI-978 (PR #1062 ronda 3, H1) — con unidades de venta marcadas pero
    // ninguna coincidiendo con la escala del precio no se fija principal
    // sola: el usuario la elige antes de guardar (el backend la exige).
    if (this.saleUomIds().length > 0 && this.principalSaleUomId() == null) {
      requirements.push({
        id: 'sale-uom-principal-missing',
        label: 'Falta la unidad principal de venta',
        reason:
          'Marcaste unidades de venta pero ninguna es la principal. Elige en cuál se expresa el precio.',
        severity: 'required',
        action: {
          label: 'Revisar unidades de medida',
          kind: 'scroll',
          target: 'stock_uom_id',
        },
      });
    }

    // S5/S10 — combinaciones de unidades imposibles: no se guardan.
    const uomViolations = this.saleUnitViolations();
    if (!this.isPureIngredient() && !this.isService && uomViolations.length > 0) {
      requirements.push({
        id: 'sale-unit-invalid',
        label: 'Revisa la unidad de venta',
        reason: uomViolations[0].message,
        severity: 'required',
        action: {
          label: 'Revisar unidad de venta',
          kind: 'scroll',
          target: 'sale-unit-section',
        },
      });
    }

    // (b2) Combo sin productos incluidos (QUI-432) -----------------------
    // Un combo que ya existía sin productos (creado por API, IA o antes de un
    // cambio de industria) se sigue guardando como antes mientras nadie toque
    // el combo: solo se exigen productos si el usuario lo activó o los editó.
    if (this.usesComboEditor(form.getRawValue()) && !this.isUntouchedLegacyCombo()) {
      const rows = this.comboItems();
      const valid = rows.filter((row) => row.product_id != null && row.quantity > 0);
      const repeated =
        new Set(valid.map((row) => row.product_id)).size !== valid.length;
      if (valid.length === 0 || valid.length !== rows.length || repeated) {
        requirements.push({
          id: 'combo_items',
          label: 'Productos incluidos en el combo',
          reason:
            valid.length === 0
              ? 'Agrega al menos un producto al combo, con su cantidad.'
              : repeated
                ? 'Un producto aparece en dos filas: deja una sola y ajusta su cantidad.'
                : 'Cada fila del combo necesita un producto y una cantidad mayor a 0.',
          severity: 'required',
          action: { label: 'Ir al combo', kind: 'scroll', target: 'combo-items-section' },
        });
      }
    }

    // (c) Stock reservado (producto simple) -------------------------------
    // QUI-575 (decisión 24A): con un separado, un traslado o una remisión
    // activa el producto se guarda si el cambio no toca su inventario; solo se
    // bloquea el cambio de stock o de configuración de inventario (mismo
    // predicado que `update()` en el backend).
    const reservedChanges = this.reservedInventoryChanges(form.getRawValue());
    if (reservedChanges.length > 0) {
      requirements.push(this.stockReservedRequirement(reservedChanges));
    }

    return requirements;
  }

  /**
   * Inventory fields exactly as `onSubmit()` sends them, to tell a real
   * inventory change from the echo of the loaded product.
   */
  private inventoryFieldsToSend(formValue: any): InventoryFieldsSnapshot {
    const usageNature: ProductUsageNature = formValue.usage_nature ?? 'sale';
    const isPureIngredient =
      (!!formValue.is_ingredient && !formValue.is_sellable) ||
      usageNature !== 'sale';
    const usesSaleUnit = !isPureIngredient && !this.isService;
    return {
      stock_quantity: formValue.track_inventory
        ? Number(formValue.stock_quantity)
        : undefined,
      track_inventory: !!formValue.track_inventory,
      stock_uom_id: usesSaleUnit
        ? saleUnitToPayload(
            this.saleUnitState(),
            this.uomOptions(),
            this.saleUnitTouched(),
            this.saleUnitOriginal,
          ).stock_uom_id
        : (formValue.stock_uom_id ?? null),
      product_type: formValue.is_ingredient
        ? 'physical'
        : formValue.product_type || 'physical',
      requires_serial_numbers: !!formValue.requires_serial_numbers,
      has_variants: this.hasVariants,
      state: formValue.state || ProductState.ACTIVE,
    };
  }

  /**
   * QUI-575 (24A) — inventory fields the form changed on a simple product
   * with active reservations. Empty when nothing blocks the save.
   */
  private reservedInventoryChanges(formValue: any): ReservedInventoryField[] {
    const product = this.product;
    if (
      !this.isEditMode() ||
      !product ||
      this.originalHadVariants() ||
      this.reservedIndicatorTotal <= 0
    ) {
      return [];
    }
    return findReservedInventoryChanges(this.inventoryFieldsToSend(formValue), {
      stock_quantity: this.originalBaseStock(),
      track_inventory: product.track_inventory !== false,
      stock_uom_id: (product as any).stock_uom_id ?? null,
      product_type: product.product_type || 'physical',
      requires_serial_numbers: !!product.requires_serial_numbers,
      has_variants: this.originalHadVariants(),
      state: product.state || ProductState.ACTIVE,
    });
  }

  /**
   * QUI-575 (24A) — «Liberar reservas» only when there are sale reservations to
   * release; when the detail failed to load the row offers to retry instead.
   */
  private withReleaseCtaForKnownReservations(
    rows: SaveRequirement[],
  ): SaveRequirement[] {
    const state = this.reservationsPanel()?.panelState();
    if (!state) return rows;
    return rows.map((row): SaveRequirement => {
      if (row.action?.kind !== 'release-reservations') return row;
      if (state.error !== null) {
        return {
          ...row,
          action: { label: 'Reintentar', kind: 'retry-reservations' },
        };
      }
      if (state.loaded && state.saleCount === 0) {
        const withoutRelease: SaveRequirement = { ...row };
        delete withoutRelease.action;
        return withoutRelease;
      }
      return row;
    });
  }

  private stockReservedRequirement(
    changedFields: ReservedInventoryField[],
  ): SaveRequirement {
    return buildStockReservedRequirement({
      reservedUnits: this.reservedIndicatorTotal,
      changedFields,
      reservations: this.reservationsPanel()?.panelState() ?? {
        error: null,
        loaded: false,
        saleCount: 0,
        keptTypes: [],
      },
    });
  }

  /**
   * Ejecuta el CTA de una fila del modal de requisitos: liberar reservas, o
   * enfocar / desplazar hasta el campo problemático.
   */
  onRequirementAction(req: SaveRequirement): void {
    if (req.action?.kind === 'release-reservations') {
      this.isRequirementsModalOpen.set(false);
      this.releaseReservations();
      return;
    }
    if (req.action?.kind === 'retry-reservations') {
      this.isRequirementsModalOpen.set(false);
      this.reservationsPanel()?.retryLoad();
      return;
    }
    if (
      req.action?.target &&
      (req.action.kind === 'focus' || req.action.kind === 'scroll')
    ) {
      this.isRequirementsModalOpen.set(false);
      const sel = `[formcontrolname="${req.action.target}"], #${req.action.target}`;
      const el = document.querySelector(sel) as HTMLElement | null;
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el?.focus?.();
    }
  }

  /**
   * Decide qué slug viaja en el payload.
   *
   * **Creación:** normaliza lo que el operador escribió; si quedó vacío manda
   * `undefined` para que el backend autogenere desde el nombre.
   *
   * **Edición:** manda `undefined` mientras el control siga mostrando el mismo
   * valor que `loadProduct()` puso ahí. Eso es lo que evita que guardar el
   * precio de un producto viejo le reescriba la URL pública.
   *
   * El motivo: `loadProduct()` normaliza el slug heredado para desbloquear el
   * formulario, pero esa normalización es presentacional. Si además se
   * enviara, editar cualquier campo cambiaría el slug persistido — y
   * `generateSlug` reescribe los acentos (`Ñandú` → `nandu`,
   * `café-especial` → `cafe-especial`). Dos efectos, los dos
   * malos:
   *
   *  1. El detalle público resuelve por coincidencia exacta del slug
   *     almacenado (`catalog.service.ts` → `getProductBySlug`), así que todo
   *     enlace, QR impreso o página indexada con el slug viejo pasa a dar
   *     "Producto no disponible" — el síntoma que QUI-504 vino a arreglar.
   *  2. `products` tiene `@@unique([store_id, slug])`. Dos productos que solo
   *     difieran en acentos colapsan al mismo slug y el segundo guardado
   *     revienta con `PROD_DUP_001`.
   *
   * Omitir el campo es seguro: el `update()` del backend solo valida unicidad
   * y escribe el slug dentro de `if (sanitizedDto.slug)`.
   */
  private resolveSlugForSubmit(
    formSlug: string | null | undefined,
  ): string | undefined {
    const typed = formSlug?.trim();

    if (!this.isEditMode()) {
      return typed ? ProductUtils.ensureMinSlugLength(ProductUtils.generateSlug(typed)) : undefined;
    }

    // Igual a lo que se cargó → el operador no lo tocó → no lo mandamos.
    if (!typed || typed === this.loadedSlugNormalized) {
      return undefined;
    }

    return ProductUtils.ensureMinSlugLength(ProductUtils.generateSlug(typed));
  }

  /**
   * QUI-1090 F8: the arrival time only applies to services that last days. The key is sent
   * only when it matters (a day-long service, or clearing a stored value), so services that
   * never used it keep the previous payload.
   */
  private arrivalTimePayload(formValue: Record<string, any>): { service_arrival_time?: string | null } {
    const minutes = serviceDurationMinutes(formValue['service_duration_minutes'], formValue['service_duration_unit']);
    const value = isDayLongService(minutes, formValue['service_duration_unit'])
      ? (formValue['service_arrival_time'] as string | null) || null
      : null;
    if (value === null && this.loadedArrivalTime === null) return {};
    return { service_arrival_time: value };
  }

  /**
   * Ticket B (agenda híbrida): the seats only apply to a service booked without a
   * professional (free or hybrid). Empty clears the limit; a service with a
   * professional does not send the key, so its stored value is untouched.
   */
  private bookingSlotCapacityPayload(formValue: Record<string, any>): { booking_slot_capacity?: number | null } {
    const mode = formValue['booking_mode'];
    if (!formValue['requires_booking'] || (mode !== 'free_booking' && mode !== 'hybrid')) return {};
    return { booking_slot_capacity: this.numOrNull(formValue['booking_slot_capacity']) };
  }

  /** El formulario del servicio es de tipo paquete: muestra la sección «Plan / paquete». */
  isPackageService(): boolean {
    return this.productForm.get('service_pricing_type')?.value === 'package';
  }

  private numOrNull(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  /**
   * Campos de plan del payload. Con tipo de cobro distinto de paquete se envían en null, así un
   * servicio que deja de ser plan no conserva datos de plan; los tramos y salidas no se tocan.
   */
  private planPayload(formValue: Record<string, any>): {
    plan_duration_nights: number | null;
    plan_price_mode?: 'per_group' | 'per_person';
    plan_departure_mode: 'fixed' | 'on_demand' | 'both' | null;
    plan_min_pax: number | null;
    plan_max_pax: number | null;
    plan_includes: string | null;
    plan_excludes: string | null;
    plan_recommendations: string | null;
  } {
    if (formValue['service_pricing_type'] !== 'package') {
      return {
        plan_duration_nights: null,
        // NOT NULL column: a non-package service leaves the mode untouched.
        plan_departure_mode: null,
        plan_min_pax: null,
        plan_max_pax: null,
        plan_includes: null,
        plan_excludes: null,
        plan_recommendations: null,
      };
    }
    const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    return {
      // Days are never sent: the server derives them from the duration (S3). Nights only exist for multi-day packages.
      plan_duration_nights: this.isMultiDayPackage() ? this.numOrNull(formValue['plan_duration_nights']) : null,
      plan_price_mode: formValue['plan_price_mode'] === 'per_person' ? 'per_person' : 'per_group',
      plan_departure_mode: formValue['plan_departure_mode'] || null,
      plan_min_pax: this.numOrNull(formValue['plan_min_pax']),
      plan_max_pax: this.numOrNull(formValue['plan_max_pax']),
      plan_includes: text(formValue['plan_includes']),
      plan_excludes: text(formValue['plan_excludes']),
      plan_recommendations: text(formValue['plan_recommendations']),
    };
  }

  onSubmit(stockUomConversion?: 'convert'): void {
    if (this.isSubmitting() || this.bookingStations().length) return;
    this.productForm.markAllAsTouched();
    const requirements = this.collectSaveRequirements();
    if (requirements.length > 0) {
      this.explainNotSaved(requirements);
      return; // NO se envía al backend, NO se muestra éxito
    }

    // Fase 1: defense-in-depth — if the user is submitting a pure-ingredient
    // product, neutralize retail fields right here so the payload cannot leak
    // sale data even if a UI race left a value behind. Idempotent.
    this.applyIngredientRetailControls();
    this.isSubmitting.set(true);
    const newImages = [
      ...this.imageUrls,
      ...(this.hasVariants ? this.generatedVariants.map((v) => v.image_url) : []),
    ];
    if (!this.imageUploads.isReady(newImages)) {
      this.toastService.info('Terminando de subir las fotos…');
      void this.imageUploads
        .settle(newImages)
        .then(() => {
          // El formulario siguió editable: se revisa otra vez antes de enviar.
          this.isSubmitting.set(false);
          this.onSubmit(stockUomConversion);
        });
      return;
    }
    this.sendProduct(stockUomConversion);
  }

  /** Vuelve a la lista, salvo que la persona ya esté en otra pantalla. */
  private leaveAfterSave(): void {
    if (this.destroyRef.destroyed) return;
    this.router.navigate(['/admin/products'], {
      queryParams: this.listBackQueryParams ?? { page: 1 },
    });
  }

  /** Dice por qué no se guardó; si la página ya se cerró, con un aviso global. */
  private explainNotSaved(requirements: SaveRequirement[]): void {
    if (this.destroyRef.destroyed) {
      this.toastService.error(requirements.map((r) => r.reason).join(' '), {
        title: 'El producto no se guardó',
        duration: 0,
      });
      return;
    }
    this.saveRequirements.set(requirements);
    this.isRequirementsModalOpen.set(true);
  }

  /** Fotos del producto. Las que no subieron se anotan en `missing`. */
  private photosPayload(
    imageReference: PhotoReferences,
    missing: MissingPhoto[],
  ): CreateProductImageDto[] {
    return this.imageUrls.flatMap((image, index) => {
      const reference = imageReference(image, this.replacedImages[index]);
      const is_main = index === this.mainImageIndex;
      if (reference.missing) {
        missing.push({
          label: `foto ${index + 1}`,
          image,
          is_main,
          replaces: reference.value ?? undefined,
        });
      }
      return reference.value === null ? [] : [{ image_url: reference.value, is_main }];
    });
  }

  /** `variant_image_url`: null = quitar, clave = reemplazar, undefined = conservar. */
  private variantPhotoPayload(
    v: GeneratedVariant,
    imageReference: PhotoReferences,
    missing: MissingPhoto[],
  ): {
    image_id: number | null | undefined;
    variant_image_url: string | null | undefined;
  } {
    if (!v.image_url) return { image_id: null, variant_image_url: null };
    if (!v.image_url.startsWith('data:')) {
      return { image_id: v.image_id, variant_image_url: undefined };
    }
    const reference = imageReference(v.image_url, v.previous_images);
    if (reference.missing) {
      missing.push({
        label: `foto de ${v.name}`,
        image: v.image_url,
        variant: { id: v.id, sku: v.sku, name: v.name },
      });
    }
    // No subió: la variante conserva la foto que tenía, si tenía.
    return reference.value === null || reference.saved
      ? { image_id: v.saved_image_id, variant_image_url: undefined }
      : { image_id: null, variant_image_url: reference.value };
  }

  private sendProduct(stockUomConversion?: 'convert'): void {
    const imageReference = this.imageUploads.references();
    const formValue = this.productForm.getRawValue();

    // Prepare Images
    const missingPhotos: MissingPhoto[] = [];
    const images = this.photosPayload(imageReference, missingPhotos);
    const shouldSendImages = this.isEditMode()
      ? this.imagesTouched()
      : images.length > 0;

    // El slug sigue el mismo criterio que las imágenes: en edición solo viaja
    // si el operador lo tocó (ver `resolveSlugForSubmit`).

    const isServiceType = formValue.product_type === 'service';

    // Fase 1: pure-ingredient short-circuit. If the product is a pure
    // ingredient (is_ingredient && !is_sellable) we DO NOT trust the form
    // value for retail-sale constructs; we force them to neutral values
    // and let the backend ignore them. This keeps the persisted DTO
    // coherent regardless of UI state.
    const usageNature: ProductUsageNature = formValue.usage_nature ?? 'sale';
    const isNonSale = usageNature !== 'sale';
    const isPureIngredient =
      (!!formValue.is_ingredient && !formValue.is_sellable) || isNonSale;
    const neutral = (v: any, fallback: any) => (isPureIngredient ? fallback : v);
    // Unidades: la sección "Unidad de venta" manda en productos vendibles;
    // insumos puros y servicios conservan lo que tenga el formulario.
    const usesSaleUnit = !isPureIngredient && !this.isService;
    const saleUnit = saleUnitToPayload(
      this.saleUnitState(),
      this.uomOptions(),
      this.saleUnitTouched(),
      this.saleUnitOriginal,
    );
    const uomFields = usesSaleUnit
      ? {
          stock_uom_id: saleUnit.stock_uom_id,
          purchase_uom_id: saleUnit.purchase_uom_id,
          price_unit_quantity: saleUnit.price_unit_quantity,
          sale_uoms: saleUnit.sale_uoms,
        }
      : {
          stock_uom_id: formValue.stock_uom_id ?? null,
          purchase_uom_id: formValue.purchase_uom_id ?? null,
          price_unit_quantity: Math.max(
            1,
            Number(formValue.price_unit_quantity ?? 1) || 1,
          ),
          sale_uoms: [] as Array<{ uom_id: number; is_principal?: boolean }>,
        };
    const pricingTypeToSend: 'unit' | 'weight' = usesSaleUnit
      ? saleUnit.pricing_type
      : typeof formValue.pricing_type === 'object'
        ? formValue.pricing_type.value
        : formValue.pricing_type || 'unit';
    const scaleCodeSource = { ...formValue, pricing_type: pricingTypeToSend };
    // Un insumo nunca se publica ni se destaca, sea o no vendible.
    const isIngredientAny = !!formValue.is_ingredient || isNonSale;

    // F-008: ids efectivos (F4 ya aplicado) para filtrar el mapa inclusivo.
    const effectiveTaxIds = this.sanitizeTaxCategoryIds(
      formValue.tax_category_ids || [],
    );

    // Basic DTO
    const productData: CreateProductDto = {
      name: formValue.name,
      slug: this.resolveSlugForSubmit(formValue.slug),
      description: formValue.description || undefined,
      cost_price: costPerStockUnit(
        Number(formValue.cost_price),
        formValue.price_unit_quantity,
      ),
      profit_margin: Number(formValue.profit_margin),
      base_price: Number(neutral(formValue.base_price, 0)),
      is_on_sale: !!neutral(formValue.is_on_sale, false),
      sale_price: Number(neutral(formValue.sale_price, 0)),
      available_for_ecommerce:
        !isIngredientAny && !!neutral(formValue.available_for_ecommerce, false),
      is_featured: !isIngredientAny && !!neutral(formValue.is_featured, false),
      allow_pos_price_override: !!neutral(formValue.allow_pos_price_override, false),
      // QUI-1119 — igual que el barcode: vaciar el SKU debe borrarlo. Con
      // `undefined` el PATCH lo omitía y respondía 200 sin cambiar nada.
      sku: formValue.sku?.trim() ?? '',
      // Vaciar el campo debe borrar el código: el PATCH ignora `undefined`, así
      // que se envía '' y el backend lo guarda como null (create y update).
      barcode: formValue.barcode?.trim() ?? '',
      scale_code: this.resolveScaleCodePayload(scaleCodeSource),
      track_inventory: !!formValue.track_inventory,
      requires_serial_numbers: !!formValue.requires_serial_numbers,
      stock_quantity: formValue.track_inventory
        ? Number(formValue.stock_quantity)
        : undefined,
      min_stock_level: !formValue.track_inventory
        ? undefined
        : formValue.min_stock_level !== null &&
          formValue.min_stock_level !== undefined &&
          formValue.min_stock_level !== ''
          ? Number(formValue.min_stock_level)
          : null,
      category_ids: formValue.category_ids || [],
      // F4 — filtro defensivo de ids IVA cuando el comercio no es responsable.
      tax_category_ids: effectiveTaxIds,
      fiscal_category_code: formValue.fiscal_category_code || null,
      iva_excluded: formValue.iva_excluded === true,
      // F-008: la página avanzada envía el MISMO mapa filtrado que el modal
      // (contrato A.2; deploy backend-primero, F-030). Filtrado a los ids ya
      // sanitizados: un IVA bloqueado no deja rastro en el mapa.
      tax_inclusive_map: buildTaxInclusivePayload(
        effectiveTaxIds,
        this.taxInclusiveMap(),
      ),
      brand_id: formValue.brand_ids?.[0]
        ? Number(formValue.brand_ids[0])
        : null,
      state: formValue.state || ProductState.ACTIVE,
      pricing_type: pricingTypeToSend,
      // Un insumo es SIEMPRE producto físico (nunca servicio ni plato).
      // Se fuerza aquí además del gating del form, por robustez ante datos
      // contradictorios o carreras de UI.
      product_type: formValue.is_ingredient
        ? 'physical'
        : formValue.product_type || 'physical',
      // QUI-651 — se envia explicitamente null cuando no hay estacion elegida, no
      // se omite: omitirlo en una edicion dejaria la estacion anterior pegada al
      // plato aunque el operador la haya limpiado.
      // En cocina fisica el selector esta oculto: se omite la clave para que el
      // backend (PATCH, undefined = no tocar) conserve la estacion guardada.
      ...(this.isPhysicalKitchen()
        ? {}
        : { kds_id: formValue.kds_id ? Number(formValue.kds_id) : null }),
      // QUI-1278 — null = según la tienda. Solo aplica a productos físicos de
      // tiendas restaurante.
      // Solo viaja si la persona lo cambió (ver `deliveryPayload`).
      ...(this.showKdsDeliveryField()
        ? deliveryPayload('kds_delivery', formValue.kds_delivery, {
            dirty: !!this.productForm.get('kds_delivery')?.dirty,
            editing: this.isEditMode(),
          })
        : {}),
      ...(this.showPaperDeliveryField()
        ? deliveryPayload('paper_delivery', formValue.paper_delivery, {
            dirty: !!this.productForm.get('paper_delivery')?.dirty,
            editing: this.isEditMode(),
          })
        : {}),
      preparation_time_minutes: formValue.preparation_time_minutes
        ? Number(formValue.preparation_time_minutes)
        : undefined,
      // Service-specific fields
      ...(isServiceType && {
        // The form shows the duration in its unit; the backend stores minutes and keeps the unit for display.
        service_duration_minutes: this.durationToMinutes(
          formValue.service_duration_minutes,
          formValue.service_duration_unit,
        ),
        service_duration_unit:
          this.durationToMinutes(formValue.service_duration_minutes, formValue.service_duration_unit) !== undefined
            ? formValue.service_duration_unit || 'minute'
            : undefined,
        rental_pricing_mode:
          formValue.requires_station && formValue.rental_pricing_mode && formValue.rental_pricing_mode !== 'none'
            ? formValue.rental_pricing_mode
            : null,
        service_modality: formValue.service_modality || undefined,
        service_pricing_type: formValue.service_pricing_type || undefined,
        ...this.arrivalTimePayload(formValue),
        ...this.planPayload(formValue),
        requires_booking: !!formValue.requires_booking,
        requires_station: !!formValue.requires_station,
        booking_mode: formValue.booking_mode || undefined,
        ...this.bookingSlotCapacityPayload(formValue),
        is_recurring: !!formValue.is_recurring,
        recurrence_interval_days: formValue.is_recurring ? Number(formValue.recurrence_interval_days || 30) : undefined,
        service_instructions: formValue.service_instructions || undefined,
        is_consultation: !!formValue.is_consultation,
        send_preconsultation: !!formValue.send_preconsultation,
        consultation_template_id: formValue.consultation_template_id || null,
        preconsultation_template_id:
          formValue.preconsultation_template_id || null,
      }),
      images: shouldSendImages ? images : undefined,
      weight: isServiceType
        ? undefined
        : formValue.weight > 0
          ? Number(formValue.weight)
          : undefined,
      dimensions: isServiceType
        ? undefined
        : formValue.dimensions &&
            (formValue.dimensions.length > 0 ||
              formValue.dimensions.width > 0 ||
              formValue.dimensions.height > 0)
          ? {
              length: Number(formValue.dimensions.length),
              width: Number(formValue.dimensions.width),
              height: Number(formValue.dimensions.height),
            }
          : undefined,
      // Multi-tarifa (Phase 4). Empaque ahora vive en cada tarifa.
      // Fase 1: pure-ingredient short-circuits multi-tier (a pure ingredient
      // does not sell through retail price tiers).
      has_multiple_price_tiers: isPureIngredient
        ? false
        : !!formValue.has_multiple_price_tiers,
      enabled_price_tier_ids: isPureIngredient
        ? []
        : !!formValue.has_multiple_price_tiers
          ? this.hasLoadedPriceTiers()
            ? this.enabledPriceTierIdsFromRows()
            : (this.product?.enabled_price_tier_ids ?? [])
          : [],
      // Sin multi-tarifa el flag no tiene sujeto: el producto solo puede
      // venderse en su unidad, así que se persiste encendido para que apagar
      // multi-tarifa no deje un producto invendible en la tienda en línea.
      offer_loose_unit: !!formValue.has_multiple_price_tiers
        ? formValue.offer_loose_unit !== false
        : true,
      // Restaurant Suite toggles (Fase B)
      usage_nature: usageNature,
      is_sellable: !isNonSale && formValue.is_sellable !== false,
      is_ingredient: usageNature === 'supply' || (!isNonSale && !!formValue.is_ingredient),
      // Un insumo no puede ser combo / menú fijo: se neutraliza por robustez.
      is_combo: formValue.is_ingredient ? false : !!formValue.is_combo,
      ...this.comboItemsPayload(formValue),
      is_batch_produced: !!formValue.is_batch_produced,
      // Solo viaja donde el formulario lo muestra (tiendas con manufactura).
      ...(this.showProductionSite() && {
        production_site: formValue.production_site || null,
        // Fuera de Planta no viaja: la planta la da Producción › Plantas (QUI-1532).
        ...(formValue.production_site === 'plant' && {
          production_plant_id: formValue.production_plant_id
            ? Number(formValue.production_plant_id)
            : null,
        }),
      }),
      // Appointment redesign phase 2 — propagar el flag al DTO
      // enviado al backend. Default `false` para preservar UX legacy.
      is_eligible_for_home_service: !!formValue.is_eligible_for_home_service,
      // Unidades (S2-S6): de la sección "Unidad de venta" vía `toPayload`;
      // insumo puro y servicios conservan lo que tenga el formulario.
      ...uomFields,
      // Se envía explícitamente null cuando queda vacía, no se omite: omitirla
      // en una edición dejaría pegada la cuenta anterior aunque el operador la
      // haya limpiado, y el ingreso seguiría acreditándose donde ya no debe.
      account_code: formValue.account_code || null,
    };

    // Add Variants - ALWAYS send the array so the backend can handle the toggle
    // When hasVariants is false, send empty array to delete all existing variants
    if (this.hasVariants) {
      productData.variants = this.generatedVariants.map((v) => {
        return {
          id: v.id,
          sku: v.sku,
          barcode: v.barcode?.trim() ? v.barcode.trim() : undefined,
          name: v.name,
          // Same price as the product = no own price: null keeps it inherited.
          price_override: variantPriceOverrideToSend(v.price, formValue.base_price),
          cost_price: costPerStockUnit(
            Number(v.cost_price),
            formValue.price_unit_quantity,
          ),
          profit_margin: Number(v.profit_margin),
          is_on_sale: !!v.is_on_sale,
          sale_price: Number(v.sale_price),
          stock_quantity: this.variantStockToSend(v, !!formValue.track_inventory),
          attributes: v.attributes,
          ...this.variantPhotoPayload(v, imageReference, missingPhotos),
          // null = heredar track_inventory del producto; true/false = override explícito
          track_inventory_override:
            v.track_inventory_override === undefined
              ? null
              : v.track_inventory_override,
          // null = heredar la cuenta del producto; un código = la variante manda.
          account_code: v.account_code || null,
          // Only service products accept these (the backend rejects them on
          // physical ones). null clears the override so the product's applies.
          ...(this.isService
            ? (() => {
                const minutes = this.durationToMinutes(v.duration_amount, v.duration_unit);
                // An invalid amount can only reach here with the block hidden (P3-3):
                // leave the variant's duration untouched instead of clearing it.
                if (minutes === undefined && variantDurationError(v.duration_amount)) return {};
                return {
                  service_duration_minutes: minutes ?? null,
                  service_duration_unit: minutes
                    ? ((v.duration_unit || 'minute') as 'minute' | 'hour' | 'day')
                    : null,
                };
              })()
            : {}),
        };
      });

      // Set base stock_quantity to the sum of variant stocks for immediate UI consistency
      // Backend syncProductStock() handles the real sync
      if (formValue.track_inventory) {
        productData.stock_quantity = this.totalVariantStock;
      }
    } else {
      // Send empty array to tell backend to delete all existing variants
      productData.variants = [];
    }

    if (this.isEditMode() && this.stockTransferMode) {
      productData.stock_transfer_mode = this.stockTransferMode;
    }
    // S9: confirmación explícita de la conversión de existencias.
    if (stockUomConversion) {
      Object.assign(productData, { stock_uom_conversion: stockUomConversion });
    }

    // Reverse transfer: disabling variants on a product that previously had variants.
    // Backend auto-sums all variant stock into base stock; flag is required as an
    // explicit confirmation (any non-reset value works).
    if (this.isEditMode() && !this.hasVariants && this.originalHadVariants()) {
      productData.variant_removal_stock_mode = 'distribute';
    }

    const request$ =
      this.isEditMode() && this.productId
        ? this.productsService.updateProduct(this.productId, productData)
        : this.productsService.createProduct(productData);

    request$.subscribe({
      next: (savedProduct: Product) => {
        // Sync per-product tier overrides only when multi-tier is enabled and
        // the user actually loaded/edited rows. Errors here are non-fatal —
        // we surface them as a toast but the product save itself succeeded.
        const shouldSyncOverrides =
          !!formValue.has_multiple_price_tiers &&
          this.hasLoadedPriceTiers() &&
          !!savedProduct?.id;

        const navigateAfterSave = () => {
          this.missingPhotos.notify(savedProduct?.id, missingPhotos);
          Promise.all([
            this.syncIntakeTemplateLink(savedProduct?.id, isServiceType),
            this.syncProductStations(savedProduct?.id, isServiceType),
            this.syncTemplateAssignment(savedProduct?.id),
          ]).then(() => this.leaveAfterSave());
        };

        // Camino limpio: éxito real "creado/actualizado correctamente".
        //
        // ERR-13 (QUI-729): el backend fuerza `is_ingredient` a false cuando el
        // tipo de negocio de la tienda no admite insumos
        // (`enforceIngredientCapability`, products.service.ts) SIN lanzar. Si el
        // admin marcó "Es insumo" y la respuesta vino desmarcada, NO celebres un
        // campo que no se guardó: avisa con un warning en lugar del toast verde.
        const finish = () => {
          if (savedProduct?.loyalty_notice) this.toastService.warning(savedProduct.loyalty_notice);
          const requestedIngredient = !!formValue.is_ingredient;
          const savedIngredient = !!savedProduct?.is_ingredient;
          if (requestedIngredient && !savedIngredient) {
            this.toastService.warning(
              'Este producto se guardó, pero no se pudo marcar como insumo: el tipo de negocio de esta tienda no lo permite.',
            );
          } else if (missingPhotos.length === 0) {
            this.toastService.success(
              this.isEditMode()
                ? 'Producto actualizado correctamente'
                : 'Producto creado correctamente',
            );
          }
          navigateAfterSave();
        };

        if (!shouldSyncOverrides) {
          finish();
          return;
        }

        this.syncTierOverridesForProduct(savedProduct.id)
          .then(() => finish())
          .catch((err) => {
            console.error('Error syncing tier overrides:', err);
            // Código de barras duplicado: es corregible AQUÍ y solo aquí. Si
            // navegamos, el mensaje anclado al campo se pierde y el comerciante
            // nunca sabe cuál presentación chocó. Nos quedamos en la página.
            const conflicts = this.rowsWithBarcodeConflict();
            if (conflicts.length > 0) {
              // El producto YA existe aunque veníamos de crear: sin promover a
              // modo edición, reintentar guardaría un duplicado del producto.
              this.product = savedProduct;
              this.productMinStockLevel.set(savedProduct?.min_stock_level ?? null);
              this.productId = savedProduct.id;
              this.isEditMode.set(true);
              this.toastService.error(
                conflicts[0].barcode_error ??
                  'El código de barras ya está en uso en esta tienda',
                'Código de barras duplicado',
              );
              this.isSubmitting.set(false);
              return;
            }
            // El producto SÍ se guardó, pero las tarifas no: el texto NO debe
            // decir "correctamente". Warning + navegar igual (no bloquear).
            this.toastService.warning(
              'Producto guardado, pero algunas tarifas no se sincronizaron. Revísalas.',
            );
            navigateAfterSave();
          });
      },
      error: (err: any) => {
        console.error('Error saving product:', err);
        // S9: no se muestra el texto técnico; se pide confirmar la conversión.
        const parsed = parseApiError(err);
        if (
          parsed.errorCode === 'PROD_UOM_CONVERSION_REQUIRED' &&
          !this.destroyRef.destroyed
        ) {
          this.isSubmitting.set(false);
          void this.confirmStockConversion(parsed.details);
          return;
        }
        // Todo error de guardado se explica en el modal (bloqueo explicado), con
        // mensaje curado en español + CTA cuando aplica. Nunca un toast genérico.
        // QUI-575 (24A): el 409 por reservas de un producto simple se explica
        // igual que la guarda local (qué reservas hay y qué hacer con ellas).
        this.explainNotSaved(
          parsed.errorCode === 'PROD_HAS_RESERVATIONS_001' &&
            !this.originalHadVariants() &&
            this.reservedIndicatorTotal > 0
            ? [
                this.stockReservedRequirement(
                  this.reservedInventoryChanges(formValue),
                ),
              ]
            : this.withReleaseCtaForKnownReservations(
                mapBackendErrorToRequirements(err),
              ),
        );
        this.isSubmitting.set(false);
      },
    });
  }

  generateAIDescription(): void {
    if (this.aiDescriptionLimitReached()) {
      this.toastService.warning(
        'Límite de generaciones alcanzado (3 por producto)',
      );
      return;
    }

    const name = this.productForm.get('name')?.value;
    if (!name?.trim()) {
      this.toastService.warning('Ingresa el nombre del producto primero');
      return;
    }

    this.isGeneratingDescription.set(true);

    const brandId = this.productForm.get('brand_ids')?.value?.[0];
    const brand = brandId
      ? this.brandOptions.find((b) => b.value === brandId)?.label
      : undefined;

    const categoryIds: number[] =
      this.productForm.get('category_ids')?.value || [];
    const category =
      categoryIds.length > 0
        ? this.categoryOptions
            .filter((c) => categoryIds.includes(c.value as number))
            .map((c) => c.label)
            .join(', ')
        : undefined;

    const payload: Record<string, any> = {
      name: name.trim(),
      base_price: this.productForm.get('base_price')?.value || undefined,
      sku: this.productForm.get('sku')?.value || undefined,
      brand,
      category,
    };

    // Remove undefined values
    Object.keys(payload).forEach((key) => {
      if (payload[key] === undefined || payload[key] === '')
        delete payload[key];
    });

    this.productsService.generateDescription(payload).subscribe({
      next: (data: any) => {
        this.productForm.get('description')?.setValue(data.description);
        this.aiDescriptionUsesLeft.update((n) => n - 1);
        const left = this.aiDescriptionUsesLeft();
        this.toastService.success(
          left > 0
            ? `Descripción generada con IA (${left} uso${left !== 1 ? 's' : ''} restante${left !== 1 ? 's' : ''})`
            : 'Descripción generada con IA (último uso)',
        );
        this.isGeneratingDescription.set(false);
      },
      error: (err: any) => {
        console.error('AI generation error:', err);
        const message = extractApiErrorMessage(err);
        this.toastService.error(message, 'Error al generar descripción');
        this.isGeneratingDescription.set(false);
      },
    });
  }

  /**
   * `scale_code` viaja como entero o `null` (vacío / oculto / no es de peso).
   * Null explícito limpia el código al editar.
   */
  private resolveScaleCodePayload(formValue: {
    scale_code?: unknown;
    pricing_type?: unknown;
  }): number | null {
    const pricing =
      typeof formValue.pricing_type === 'object' && formValue.pricing_type
        ? (formValue.pricing_type as { value?: string }).value
        : formValue.pricing_type;
    if (pricing !== 'weight') return null;
    const raw = formValue.scale_code;
    if (raw === null || raw === undefined || raw === '') return null;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1 && n <= 999999 ? n : null;
  }

  getErrorMessage(fieldName: string): string {
    const field = this.productForm.get(fieldName);
    if (!field || !field.errors || !field.touched) return '';
    if (field.errors['required']) return 'Campo obligatorio';
    // QUI-1122: the duration is a whole number >= 1 (decimals and 0 get the same message).
    if (fieldName === 'service_duration_minutes' && (field.errors['min'] || field.errors['pattern'])) {
      return DURATION_INTEGER_MESSAGE;
    }
    if (field.errors['min']) return `Valor mínimo: ${field.errors['min'].min}`;
    if (field.errors['max']) return `Valor máximo: ${field.errors['max'].max}`;
    if (field.errors['pattern'] && fieldName === 'scale_code') return 'Debe ser un número entero';
    if (field.errors['pattern'] && fieldName === 'service_arrival_time') return 'Usa el formato HH:mm';
    // QUI-504: el slug se valida con ValidationUtils.slugValidator (regex
    // /^[a-z0-9-]+$/). Si el operador pega algo con espacios, mayúsculas o
    // caracteres raros, mostramos mensaje específico en lugar del genérico.
    if (field.errors['invalidSlug']) {
      return 'Solo letras minúsculas, números y guiones (sin espacios ni acentos)';
    }
    return 'Valor inválido';
  }

  // Memoizado por referencia de product: el modal lo recibe como input signal
  // y un objeto nuevo por lectura dispara sus effects en cada CD
  private _adjustmentPreselected: PreselectedProduct | null = null;
  private _adjustmentPreselectedSource: Product | null = null;

  get adjustmentPreselectedProduct(): PreselectedProduct | null {
    if (!this.product) return null;
    if (this._adjustmentPreselectedSource !== this.product) {
      this._adjustmentPreselectedSource = this.product;
      this._adjustmentPreselected = {
        id: this.product.id,
        name: this.product.name,
        sku: this.product.sku ?? null,
      };
    }
    return this._adjustmentPreselected;
  }

  // Adjustment Modal
  openAdjustmentModal(): void {
    this.isAdjustmentModalOpen = true;
    if (this.adjustmentLocationOptions.length === 0) {
      this.inventoryService.getLocations().subscribe({
        next: (response) => {
          const locations = response.data || [];
          this.adjustmentLocationOptions = locations.map((l: any) => ({
            value: l.id,
            label: l.name,
          }));
        },
        error: () => {},
      });
    }
  }

  openStockAdjustment(): void {
    this.openAdjustmentModal();
  }

  goToPurchase(): void {
    if (this.productId) {
      this.router.navigate(['/admin/inventory/pop'], {
        queryParams: { product_id: this.productId },
      });
    }
  }

  /**
   * CTA para insumos producidos en lote (`is_batch_produced`): el stock de
   * estos insumos no se compra, se PRODUCE vía Producción › Órdenes de producción.
   * Navega al módulo de órdenes de producción (ruta absoluta, misma
   * convención que `goToPurchase`).
   */
  goToProduction(): void {
    this.router.navigate(['/admin/manufacturing/orders']);
  }

  closeAdjustmentModal(): void {
    this.isAdjustmentModalOpen = false;
  }

  onAdjustmentSave(dto: BatchCreateAdjustmentsRequest): void {
    this.isAdjusting = true;
    this.inventoryService.batchCreateAdjustments(dto).subscribe({
      next: () => {
        this.toastService.success(
          'Existencias actualizadas. Solo falta la aprobación.',
        );
        this.isAdjusting = false;
        this.closeAdjustmentModal();
        if (this.productId) {
          this.loadProduct(this.productId);
        }
      },
      error: (err) => {
        console.error('Error creating adjustments', err);
        this.toastService.error(err || 'Error al realizar los ajustes');
        this.isAdjusting = false;
      },
    });
  }

  onAdjustmentSaveAndComplete(dto: BatchCreateAdjustmentsRequest): void {
    this.isAdjusting = true;
    this.inventoryService.batchCreateAndComplete(dto).subscribe({
      next: () => {
        this.toastService.success('Existencias actualizadas y ajuste aprobado.');
        this.isAdjusting = false;
        this.closeAdjustmentModal();
        if (this.productId) {
          this.loadProduct(this.productId);
        }
      },
      error: (err) => {
        console.error('Error creating adjustments', err);
        this.toastService.error(err || 'Error al realizar los ajustes');
        this.isAdjusting = false;
      },
    });
  }

  // Product states
  /**
   * QUI-1097: «Archivado» = eliminado. The state selector never offers it, not
   * even read-only: deleting only happens through the Delete action (inventory
   * write-off, reservation check, audit) and an archived product never opens here.
   */
  readonly productStateButtonOptions = PRODUCT_STATE_BUTTON_OPTIONS;

  // Confirmación de cambio de estado (solo en edición)
  onStateChange(newState: string): void {
    if (!this.isEditMode()) return; // En creación no requiere confirmación

    const previousState = this.productForm.get('state')?.value;
    if (previousState === newState) return;

    this.dialogService
      .confirm({
        title: 'Change Product Status',
        message: `Are you sure you want to change the product status to "${this.formatStatus(newState)}"? This action cannot be undone and may affect product visibility.`,
        confirmText: 'Change Status',
        cancelText: 'Cancel',
        confirmVariant: 'danger',
      })
      .then((confirmed: boolean) => {
        if (!confirmed) {
          // Revert: el formControl ya cambió vía CVA, restaurar al valor previo
          this.productForm
            .get('state')
            ?.setValue(previousState, { emitEvent: false });
        }
      });
  }

  /** @deprecated Use onStateChange instead */
  updateProductState(newState: string): void {
    this.productForm.get('state')?.setValue(newState);
  }

  // Helper methods (copiados de order-details)
  getStatusColor(status: string): string {
    const statusColors: { [key: string]: string } = {
      active: 'bg-green-100 text-green-800',
      inactive: 'bg-yellow-100 text-yellow-800',
      archived: 'bg-red-100 text-red-800',
    };
    return statusColors[status] || 'bg-gray-100 text-gray-800';
  }

  formatStatus(status: string | undefined): string {
    if (!status) return 'Unknown';
    return status.charAt(0).toUpperCase() + status.slice(1);
  }

  // ─── Provider Assignment (requires_booking services) ───

  loadProviders(productId: number): void {
    this.loadingProviders.set(true);
    this.reservationsService
      .getProvidersForService(productId, { includeInactive: true })
      .subscribe({
        next: (providers) => {
          this.assignedProviders.set(providers);
          this.loadingProviders.set(false);
        },
        error: () => {
          this.loadingProviders.set(false);
        },
      });
  }

  loadAllProviders(): void {
    this.reservationsService.getProviders().subscribe({
      next: (providers) => this.allProviders.set(providers),
      error: () => {},
    });
  }

  availableProvidersForProduct(): ServiceProvider[] {
    const assignedIds = new Set(this.assignedProviders().map((p) => p.id));
    return this.allProviders().filter((p) => !assignedIds.has(p.id));
  }

  onProvidersSelectionChange(ids: (string | number)[]): void {
    if (!this.productId) return;
    const nextIds = new Set(ids.map(Number));
    const currentIds = new Set(this.assignedProviderIds());
    const toAdd = [...nextIds].filter((id) => !currentIds.has(id));
    const toRemove = [...currentIds].filter((id) => !nextIds.has(id));
    toAdd.forEach((id) => this.addProviderToService(id));
    toRemove.forEach((id) => this.removeProviderFromService(id));
  }

  addProviderToService(providerIdStr: string | number): void {
    const providerId = Number(providerIdStr);
    if (!providerId || !this.productId) return;
    this.reservationsService
      .assignServiceToProvider(providerId, this.productId)
      .subscribe({
        next: () => {
          this.toastService.success('Proveedor asignado al servicio');
          this.loadProviders(this.productId!);
        },
        error: (err) => {
          this.toastService.error(
            serviceProviderErrorMessage(err, 'No se pudo asignar el profesional al servicio'),
          );
          // Re-sync the selector with what is really assigned.
          this.loadProviders(this.productId!);
        },
      });
  }

  removeProviderFromService(providerId: number): void {
    if (!this.productId) return;
    this.reservationsService
      .removeServiceFromProvider(providerId, this.productId)
      .subscribe({
        next: () => {
          this.toastService.success('Proveedor removido del servicio');
          this.loadProviders(this.productId!);
        },
        error: (err) => {
          this.toastService.error(
            serviceProviderErrorMessage(err, 'No se pudo quitar el profesional del servicio'),
          );
        },
      });
  }

  getProviderInitials(provider: ServiceProvider): string {
    if (provider.display_name) {
      return provider.display_name
        .split(' ')
        .map((w) => w[0])
        .join('')
        .toUpperCase()
        .substring(0, 2);
    }
    const resolved = providerDisplayName(provider);
    if (resolved) {
      return resolved
        .split(' ')
        .filter(Boolean)
        .map((w) => w[0])
        .join('')
        .toUpperCase()
        .substring(0, 2);
    }
    return '??';
  }

  goToScheduleConfig(): void {
    this.router.navigate(['/admin/reservations/schedules']);
  }

  // ─── Multi-tarifa (Phase 4) ────────────────────────────────────────────

  /** Convenience getter used by template to read the toggle. */
  get isMultiTierEnabled(): boolean {
    return !!this.productForm.get('has_multiple_price_tiers')?.value;
  }

  /**
   * Handler for the "Activar precios multi-tarifa" toggle. Lazy-loads the
   * tier catalog the first time it's enabled.
   */
  /**
   * ¿Activar multi-tarifa costaría variantes? Gobierna el aviso permanente de la
   * sección; el diálogo de `onMultiTierToggle` es la confirmación del costo.
   */
  get multiTierWouldRemoveVariants(): boolean {
    return this.hasVariants && !this.isMultiTierEnabled;
  }

  /** Multi-tarifa activa ⇒ la sección de variantes queda cerrada e informada. */
  get variantsBlockedByMultiTier(): boolean {
    return this.isMultiTierEnabled;
  }

  onMultiTierToggle(enabled: boolean): void {
    // Multi-tarifa ⊕ variantes: activar presentaciones sobre un producto con
    // variantes las elimina. Se pide confirmación explícita con el costo en
    // números (cuántas variantes y cuánto stock vuelve al stock base) en vez de
    // dejar que el backend lo rechace al guardar.
    if (enabled && this.hasVariants) {
      const count = this.generatedVariants.length;
      const stock = this.totalVariantStock;
      this.dialogService
        .confirm({
          title: 'Multi-tarifa desactiva variantes',
          message:
            'Las presentaciones de venta y las variantes son excluyentes: el precio y el descuento de ' +
            'stock no pueden depender de dos ejes a la vez. ' +
            (count > 0
              ? `Al activar multi-tarifa se eliminarán las ${count} variante${
                  count === 1 ? '' : 's'
                } de este producto` +
                (stock > 0
                  ? ` y sus ${stock} unidades volverán al stock base.`
                  : '.')
              : 'Al activar multi-tarifa se desactivará la configuración de variantes.'),
          confirmText: 'Activar multi-tarifa',
          cancelText: 'Cancelar',
          confirmVariant: 'danger',
        })
        .then((confirmed: boolean) => {
          if (!confirmed) {
            // El toggle ya se pintó encendido: hay que devolverlo a su estado.
            this.productForm
              .get('has_multiple_price_tiers')
              ?.setValue(false, { emitEvent: false });
            return;
          }
          this.applyVariantToggle(false);
          this.onMultiTierToggle(true);
        });
      return;
    }

    this.productForm
      .get('has_multiple_price_tiers')
      ?.setValue(enabled, { emitEvent: false });

    if (!enabled) return;
    if (this.hasLoadedPriceTiers()) return;

    if (this.productId) {
      this.loadPriceTiersForProduct(
        this.productId,
        this.product?.enabled_price_tier_ids,
      );
    } else {
      // Create mode: load tiers anyway so the user sees the catalog and the
      // help message. Overrides cannot be persisted until the product is saved.
      this.loadPriceTiersForCreateMode();
    }
  }

  /**
   * Loads active tiers + existing overrides for an existing product. Combines
   * them into rows so the UI can render in a single render pass.
   */
  private loadPriceTiersForProduct(
    productId: number,
    enabledPriceTierIds?: number[],
  ): void {
    this.isLoadingPriceTiers.set(true);
    forkJoin({
      tiers: this.priceTiersService
        .list({ is_active: true, limit: 200 })
        .pipe(catchError(() => of([] as PriceTier[]))),
      overrides: this.priceTiersService
        .getProductOverrides(productId)
        .pipe(catchError(() => of([] as ProductPriceTierOverride[]))),
    }).subscribe({
      next: ({ tiers, overrides }) => {
        // MVP: only base-product overrides (variant_id null/undefined) are
        // surfaced. Per-variant overrides are deferred (see PriceTierOverrideRow doc).
        const baseOverrides = overrides.filter(
          (o) => o.variant_id === null || o.variant_id === undefined,
        );
        const overrideByTierId = new Map<number, ProductPriceTierOverride>();
        for (const o of baseOverrides) {
          overrideByTierId.set(o.price_tier_id, o);
        }

        const enabledSet =
          enabledPriceTierIds === undefined
            ? new Set(tiers.map((tier) => tier.id))
            : new Set(enabledPriceTierIds.map(Number));

        const rows: PriceTierOverrideRow[] = tiers
          .slice()
          .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
          .map((tier) => {
            const override = overrideByTierId.get(tier.id);
            const existingPrice =
              override && override.override_price !== null
                ? Number(override.override_price)
                : null;
            const existingUnits =
              override &&
              override.override_units_per_package !== null &&
              override.override_units_per_package !== undefined
                ? Number(override.override_units_per_package)
                : null;
            const enabled = enabledSet.has(tier.id);
            const isDefault = override?.is_default === true;
            // El barcode viaja proyectado desde el assignment. Si la lectura no
            // lo expone llega `undefined` y la fila arranca vacía, que es el
            // estado seguro: un guardado sin tocar el campo no manda `barcode`
            // y por tanto no borra nada.
            const existingBarcode = override?.barcode
              ? String(override.barcode)
              : null;
            return {
              tier,
              enabled,
              initial_enabled: enabled,
              override_price: existingPrice,
              initial_override_price: existingPrice,
              override_units_per_package: existingUnits,
              initial_override_units_per_package: existingUnits,
              is_default: isDefault,
              initial_is_default: isDefault,
              barcode: existingBarcode,
              initial_barcode: existingBarcode,
              barcode_error: null,
            };
          });

        this.priceTierRows.set(rows);
        this.hasLoadedPriceTiers.set(true);
        this.isLoadingPriceTiers.set(false);
      },
      error: (err) => {
        console.error('Error loading price tiers:', err);
        const message = extractApiErrorMessage(err);
        this.toastService.error(message, 'Error al cargar tarifas');
        this.isLoadingPriceTiers.set(false);
      },
    });
  }

  /**
   * Create-mode load: only fetches the tier catalog. Overrides cannot be
   * persisted because there's no product ID yet — the UI shows a warning
   * banner instructing the user to save first.
   */
  private loadPriceTiersForCreateMode(): void {
    this.isLoadingPriceTiers.set(true);
    this.priceTiersService.list({ is_active: true, limit: 200 }).subscribe({
      next: (tiers) => {
        const rows: PriceTierOverrideRow[] = tiers
          .slice()
          .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
          .map((tier) => ({
            tier,
            enabled: true,
            initial_enabled: true,
            override_price: null,
            initial_override_price: null,
            override_units_per_package: null,
            initial_override_units_per_package: null,
            is_default: false,
            initial_is_default: false,
            barcode: null,
            initial_barcode: null,
            barcode_error: null,
          }));
        this.priceTierRows.set(rows);
        this.hasLoadedPriceTiers.set(true);
        this.isLoadingPriceTiers.set(false);
      },
      error: (err) => {
        console.error('Error loading price tiers:', err);
        const message = extractApiErrorMessage(err);
        this.toastService.error(message, 'Error al cargar tarifas');
        this.isLoadingPriceTiers.set(false);
      },
    });
  }

  // ─── Multi-selector wiring (mimics Promociones) ─────────────────────────

  /** All loaded tiers presented as multi-selector options (search + chips). */
  readonly priceTierSelectorOptions = computed<MultiSelectorOption[]>(() =>
    this.priceTierRows().map((row) => ({
      value: row.tier.id,
      label: row.tier.name,
      description: this.tierOptionDescription(row.tier),
      icon: row.tier.is_package_unit ? 'package' : undefined,
    })),
  );

  /** Ids of the currently enabled tiers — bound to the multi-selector value. */
  readonly selectedPriceTierIds = computed<number[]>(() =>
    this.priceTierRows()
      .filter((row) => row.enabled)
      .map((row) => row.tier.id),
  );

  /**
   * Only the enabled tiers render configurable rows below the multi-selector.
   * Reads `formUpdateTrigger` so the per-row price/margin/fallback recompute
   * live when the user edits `base_price`/`cost_price` in the pricing section
   * (those are plain reactive-form values, not signals).
   */
  readonly selectedPriceTierRows = computed<PriceTierOverrideRow[]>(() => {
    this.formUpdateTrigger(); // re-render on form value/status changes
    return this.priceTierRows().filter((row) => row.enabled);
  });

  private tierOptionDescription(tier: PriceTier): string | undefined {
    const parts: string[] = [];
    if (tier.is_default) parts.push('Por defecto');
    const rule = describePriceTierRule(tier);
    if (rule) parts.push(rule);
    const pack = resolvePackSize(tier.units_per_package, null);
    if (pack > 1) parts.push(`Empaque x${pack}`);
    return parts.length ? parts.join(' · ') : undefined;
  }

  /**
   * Multi-selector valueChange handler. Enables exactly the selected tiers and
   * disables the rest. Deselecting a tier marks its override for removal on save
   * (override fields are reset so the diff in syncTierOverridesForProduct issues
   * the DELETE).
   */
  onPriceTiersChange(ids: (string | number)[]): void {
    const enabledSet = new Set(ids.map((id) => Number(id)));
    const next = this.priceTierRows().map((row) => {
      const enabled = enabledSet.has(row.tier.id);
      if (enabled === row.enabled) return { ...row, enabled };
      // Deselected → drop any pending override so the row inherits the default
      // (the DELETE is issued from the diff when it had a persisted override).
      return enabled
        ? { ...row, enabled }
        : {
            ...row,
            enabled,
            override_price: null,
            override_units_per_package: null,
          };
    });
    this.priceTierRows.set(next);
  }

  /**
   * Marca una presentación como la por defecto del producto. Se comporta como
   * un radio: marcar una desmarca el resto en el mismo set, porque el backend
   * garantiza un único default por producto vía índice único parcial y enviar
   * dos sería un conflicto garantizado.
   *
   * Volver a pulsar la que ya estaba marcada la desmarca (queda sin default y
   * el producto vuelve a venderse en su unidad principal).
   */
  toggleDefaultTierRow(tierId: number): void {
    const current = this.priceTierRows();
    const alreadyDefault = current.some(
      (row) => row.tier.id === tierId && row.is_default,
    );
    this.priceTierRows.set(
      current.map((row) => ({
        ...row,
        is_default: alreadyDefault ? false : row.tier.id === tierId,
      })),
    );
  }

  /** Solo una unidad de venta puede ser la presentación por defecto. */
  canBeDefaultRow(row: PriceTierOverrideRow): boolean {
    return row.tier.kind === 'sale_unit';
  }

  /**
   * Solo las unidades de venta llevan código de barras: `customer_tier` dice a
   * QUIÉN se le vende (mayorista, distribuidor), y un descuento por cliente no
   * tiene empaque que pistolear. Ponerle código sería prometer un escaneo que
   * ninguna caja va a producir.
   */
  isSaleUnitRow(row: PriceTierOverrideRow): boolean {
    return row.tier.kind === 'sale_unit';
  }

  // ─── Pack size + price/margin helpers ───────────────────────────────────

  /**
   * Effective pack size for a row: override_units_per_package ?? tier default.
   * A pack size > 1 means the override price is the WHOLE-PACKAGE price.
   */
  getRowPackSize(row: PriceTierOverrideRow): number {
    return resolvePackSize(
      row.tier.units_per_package,
      row.override_units_per_package,
    );
  }

  /**
   * Traduce el factor de una presentación a la unidad de stock del producto y,
   * si existe, a una unidad grande del catálogo: "1 Rollo = 20.000 mm = 20 m".
   *
   * El número suelto ("20000") no significa nada sin la unidad, y es
   * exactamente donde un comerciante se equivoca de tres ceros. Devuelve
   * `null` cuando el producto no declara unidad de stock o la presentación no
   * tiene empaque, que es el caso de todo el catálogo por pieza.
   */
  getRowPackExplainer(row: PriceTierOverrideRow): string | null {
    const packSize = this.getRowPackSize(row);
    if (packSize <= 1) return null;
    const stock = this.selectedStockUom();
    if (!stock) return null;
    const sf = Number(stock.factor_to_base);
    if (!Number.isFinite(sf) || sf <= 0) return null;

    const base = `1 ${row.tier.name} = ${packSize.toLocaleString('es-CO')} ${stock.code}`;
    const match = this.uomOptions().find(
      (u) =>
        u.dimension === stock.dimension &&
        Number(u.factor_to_base) > sf &&
        Math.abs((packSize * sf) / Number(u.factor_to_base) - 1) < 1e-9,
    );
    if (match) return `${base} = 1 ${match.code}`;

    const readable = this.uomOptions()
      .filter(
        (u) => u.dimension === stock.dimension && Number(u.factor_to_base) > sf,
      )
      .map((u) => ({ u, value: (packSize * sf) / Number(u.factor_to_base) }))
      .filter(({ value }) => value >= 1 && Number.isInteger(value))
      .sort((a, b) => a.value - b.value)[0];
    return readable
      ? `${base} = ${readable.value.toLocaleString('es-CO')} ${readable.u.code}`
      : base;
  }

  /** Whole-package acquisition cost = costo por unidad de inventario × packSize. */
  getRowPackageCost(row: PriceTierOverrideRow): number {
    const cost = costPerStockUnit(
      Number(this.productForm.get('cost_price')?.value || 0),
      this.productForm.get('price_unit_quantity')?.value,
    );
    return cost * this.getRowPackSize(row);
  }

  /** True when cost_price <= 0 so margin cannot be derived (disable margin UI). */
  get costPriceIsZero(): boolean {
    return Number(this.productForm.get('cost_price')?.value || 0) <= 0;
  }

  /**
   * Whole-package price suggested when no override is set: the tier rule on
   * base_price × packSize (same kernel as the backend). Null when the rule is
   * relative and base_price is 0.
   */
  getTierFallbackPrice(row: PriceTierOverrideRow): number | null {
    const basePrice = Number(this.productForm.get('base_price')?.value || 0);
    return tierFallbackPackagePrice(
      basePrice,
      this.getRowPackSize(row),
      row.tier,
    );
  }

  /** Effective whole-package price used for margin display: override or fallback. */
  getRowEffectivePrice(row: PriceTierOverrideRow): number | null {
    if (row.override_price !== null && row.override_price !== undefined) {
      return row.override_price;
    }
    return this.getTierFallbackPrice(row);
  }

  /**
   * Margin % of a row against the whole-package cost. Returns null when the
   * cost is non-positive or there is no resolvable price.
   */
  getRowMargin(row: PriceTierOverrideRow): number | null {
    const packageCost = this.getRowPackageCost(row);
    if (packageCost <= 0) return null;
    const price = this.getRowEffectivePrice(row);
    if (price === null) return null;
    return Number((((price - packageCost) / packageCost) * 100).toFixed(2));
  }

  /** Update one row's override price (called from the price input). */
  updateTierOverridePrice(tierId: number, value: number | null): void {
    const next = this.priceTierRows().map((row) => {
      if (row.tier.id !== tierId) return row;
      return { ...row, override_price: this.normalizePrice(value) };
    });
    this.priceTierRows.set(next);
  }

  /**
   * BIDIRECTIONAL: editing the margin recomputes the WHOLE-PACKAGE override
   * price. price = packageCost * (1 + margin/100), where
   * packageCost = cost_price * packSize. No-op when cost is non-positive.
   */
  updateTierOverrideMargin(tierId: number, marginValue: number | null): void {
    const next = this.priceTierRows().map((row) => {
      if (row.tier.id !== tierId) return row;
      const packageCost = this.getRowPackageCost(row);
      if (packageCost <= 0) return row; // cost guard — cannot derive price
      if (marginValue === null || marginValue === undefined) {
        // Clearing margin clears the override → fall back to tier default.
        return { ...row, override_price: null };
      }
      const margin = Number(marginValue);
      if (!Number.isFinite(margin)) return row;
      const price = Number((packageCost * (1 + margin / 100)).toFixed(2));
      return { ...row, override_price: this.normalizePrice(price) };
    });
    this.priceTierRows.set(next);
  }

  /**
   * Override the units-per-package for THIS product on a given tier.
   * Empty/invalid (< 2) => inherit the tier default. Re-resolves pack size so a
   * downstream price/margin read reflects the new packaging immediately.
   */
  updateTierOverrideUnits(tierId: number, value: number | null): void {
    const next = this.priceTierRows().map((row) => {
      if (row.tier.id !== tierId) return row;
      let parsed: number | null = null;
      if (value !== null && value !== undefined) {
        const n = Number(value);
        parsed = Number.isFinite(n) && n >= 2 ? Math.floor(n) : null;
      }
      return { ...row, override_units_per_package: parsed };
    });
    this.priceTierRows.set(next);
  }

  /**
   * Código de barras de la presentación. Se guarda crudo (sin trim) para no
   * pelear con lo que el usuario está tecleando; la normalización ocurre al
   * enviar. Editarlo limpia el error de duplicado anterior: el 409 describe el
   * código viejo y dejarlo puesto haría creer que el nuevo también choca.
   */
  updateTierOverrideBarcode(tierId: number, value: string | null): void {
    const next = this.priceTierRows().map((row) => {
      if (row.tier.id !== tierId) return row;
      return { ...row, barcode: value ?? null, barcode_error: null };
    });
    this.priceTierRows.set(next);
  }

  /** Error de duplicado a pintar bajo el input de la fila. */
  getRowBarcodeError(row: PriceTierOverrideRow): string {
    return row.barcode_error ?? '';
  }

  private normalizePrice(value: number | null): number | null {
    if (value === null || value === undefined) return null;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  toggleTierAssignment(tierId: number, enabled: boolean): void {
    const next = this.priceTierRows().map((row) => {
      if (row.tier.id !== tierId) return row;
      // Disabling drops any pending override so the row inherits the default
      // (and the diff in syncTierOverridesForProduct issues the DELETE).
      return enabled
        ? { ...row, enabled }
        : {
            ...row,
            enabled,
            override_price: null,
            override_units_per_package: null,
          };
    });
    this.priceTierRows.set(next);
  }

  /** Clear an override row's price (user clicked "Limpiar"). */
  clearTierOverride(tierId: number): void {
    this.updateTierOverridePrice(tierId, null);
  }

  private enabledPriceTierIdsFromRows(): number[] {
    if (!this.hasLoadedPriceTiers()) return [];
    return this.priceTierRows()
      .filter((row) => row.enabled)
      .map((row) => row.tier.id);
  }

  /**
   * Marca en la fila el mensaje del 409 de código duplicado, tal como lo
   * redactó el backend. Devuelve `true` cuando el error era ese, para que el
   * caller decida si se queda en la página en vez de navegar.
   */
  private flagBarcodeConflict(tierId: number, err: unknown): boolean {
    if (!isPriceTierOverrideApiError(err)) return false;
    if (err.errorCode !== 'PROD_BARCODE_DUP_001') return false;
    this.priceTierRows.set(
      this.priceTierRows().map((row) =>
        row.tier.id === tierId ? { ...row, barcode_error: err.message } : row,
      ),
    );
    return true;
  }

  /** Filas con un conflicto de código de barras pendiente de corregir. */
  readonly rowsWithBarcodeConflict = computed<PriceTierOverrideRow[]>(() =>
    this.priceTierRows().filter((row) => !!row.barcode_error),
  );

  /**
   * Compute the diff between current rows and their initial snapshot and
   * issue the corresponding PUT/DELETE calls. Resolves when all calls finish.
   * A row is persisted when its price, units-per-package OR barcode changed,
   * and removed when all of them are cleared.
   */
  private syncTierOverridesForProduct(productId: number): Promise<void> {
    const rows = this.priceTierRows();
    if (rows.length === 0) return Promise.resolve();

    const operations: Promise<unknown>[] = [];

    for (const row of rows) {
      const priceChanged = row.initial_override_price !== row.override_price;
      const unitsChanged =
        row.initial_override_units_per_package !==
        row.override_units_per_package;
      const defaultChanged = row.initial_is_default !== row.is_default;

      // El código vive en el ASSIGNMENT, y el assignment lo sincroniza el
      // guardado del producto vía `enabled_price_tier_ids` — que corre ANTES
      // que esto. Tocar el código de una fila deseleccionada recrearía el
      // assignment que el guardado acaba de borrar, así que el barcode solo se
      // envía en filas habilitadas.
      const currentBarcode = (row.barcode ?? '').trim();
      const initialBarcode = (row.initial_barcode ?? '').trim();
      const barcodeChanged =
        row.enabled &&
        (currentBarcode !== initialBarcode ||
          // Rehabilitar una tarifa recrea su assignment sin código: hay que
          // reescribirlo aunque el texto no haya cambiado.
          (!row.initial_enabled && currentBarcode !== ''));
      const hasBarcode = row.enabled && currentBarcode !== '';

      if (!priceChanged && !unitsChanged && !defaultChanged && !barcodeChanged)
        continue;

      const hasPrice =
        row.override_price !== null && row.override_price !== undefined;
      const hasUnits =
        row.override_units_per_package !== null &&
        row.override_units_per_package !== undefined;

      // Un cambio de default se persiste aunque no haya precio ni empaque: el
      // default vive en el assignment, no en el override, así que borrar la fila
      // perdería la marca. Lo mismo aplica al código de barras.
      if (!hasPrice && !hasUnits && !row.is_default && !hasBarcode) {
        // Nothing left to persist → delete the override (variant_id omitted).
        // Si además había un código y quedó vacío, primero hay que mandar el
        // `''` que lo borra del assignment: el DELETE solo toca el override.
        const removal = () =>
          this.priceTiersService
            .removeProductOverride(productId, row.tier.id)
            .toPromise();

        operations.push(
          (barcodeChanged
            ? this.priceTiersService
                .upsertProductOverride(productId, row.tier.id, { barcode: '' })
                .toPromise()
                .then(removal)
            : removal()
          ).catch((err) => {
            console.error(
              `Error removing override for tier ${row.tier.id}:`,
              err,
            );
            this.flagBarcodeConflict(row.tier.id, err);
            throw err;
          }),
        );
      } else {
        operations.push(
          this.priceTiersService
            .upsertProductOverride(productId, row.tier.id, {
              override_price: hasPrice ? Number(row.override_price) : undefined,
              override_units_per_package: hasUnits
                ? Number(row.override_units_per_package)
                : undefined,
              // El margen NO se envía: el backend lo deriva del precio con
              // criterio cost-anchor, así que mandarlo sería redundante y el
              // precio ganaría igual. Enviar solo el default cuando cambió.
              ...(defaultChanged ? { is_default: row.is_default } : {}),
              // Cadena vacía = borrar el código. Omitirlo = dejarlo como está.
              ...(barcodeChanged ? { barcode: currentBarcode } : {}),
            })
            .toPromise()
            .catch((err) => {
              console.error(
                `Error upserting override for tier ${row.tier.id}:`,
                err,
              );
              this.flagBarcodeConflict(row.tier.id, err);
              throw err;
            }),
        );
      }
    }

    if (operations.length === 0) return Promise.resolve();

    this.isSyncingOverrides.set(true);
    return Promise.all(operations)
      .then(() => {
        this.priceTierCache.invalidateProductOverrides(productId);
        // Update snapshots so subsequent edits diff correctly.
        const refreshed = this.priceTierRows().map((row) => ({
          ...row,
          initial_enabled: row.enabled,
          initial_override_price: row.override_price,
          initial_override_units_per_package: row.override_units_per_package,
          initial_is_default: row.is_default,
          initial_barcode: row.barcode,
          barcode_error: null,
        }));
        this.priceTierRows.set(refreshed);
      })
      .finally(() => {
        this.isSyncingOverrides.set(false);
      });
  }

  // ─── Variant track_inventory_override helpers ──────────────────────────────
  readonly variantTrackInventoryOptions: SelectorOption[] = [
    { value: 'inherit', label: 'Heredar del producto' },
    { value: 'track', label: 'Manejar stock' },
    { value: 'availability_only', label: 'Solo disponibilidad (sin stock)' },
  ];

  /** Convert the tri-state override boolean | null into a selector string value. */
  getVariantTrackInventoryValue(variant: GeneratedVariant): string {
    if (variant.track_inventory_override === true) return 'track';
    if (variant.track_inventory_override === false) return 'availability_only';
    return 'inherit';
  }

  /** Handle selector change → map back to boolean | null and enforce parent rules. */
  updateVariantTrackInventoryOverride(
    variant: GeneratedVariant,
    value: string,
  ): void {
    const parentTrackInventory =
      this.productForm.get('track_inventory')?.value === true;

    let next: boolean | null | undefined;
    if (value === 'track') next = true;
    else if (value === 'availability_only') next = false;
    else next = undefined;

    // Guardrail: if parent does NOT track inventory, a variant cannot force 'track'.
    if (!parentTrackInventory && next === true) {
      this.toastService.error(
        'El producto no rastrea inventario. La variante no puede activar control de stock.',
        'Configuración incompatible',
      );
      return;
    }

    variant.track_inventory_override = next;
    // Trigger CD for the template — array mutation is not signal-backed here
    this.generatedVariants = [...this.generatedVariants];
  }

  // ─── QUI-431: Números de serie — resumen + gestor en modal LG ───────────
  //
  // La página solo muestra un RESUMEN compacto (contadores del pool) y un botón
  // que abre el modal completo de gestión (app-product-serials-manager-modal).
  // Solo aplica a productos serializados (requires_serial_numbers = true) y el
  // resumen solo se carga en modo edición (necesita productId + stock).

  /** Visibilidad del modal completo de gestión de seriales (zoneless model). */
  readonly serialsManagerOpen = signal(false);

  /** Contadores del pool de seriales del producto (resumen compacto). */
  readonly serialSummary = signal<SerialSummary>({
    total: 0,
    by_status: {},
    warranty_expired: 0,
    warranty_expiring_soon: 0,
  });

  /** True cuando el toggle requires_serial_numbers está activo. */
  get isSerialized(): boolean {
    return !!this.productForm.get('requires_serial_numbers')?.value;
  }

  /**
   * Conteo de seriales por estado del resumen, con fallback a 0 cuando el
   * backend omite un estado sin filas. (Encapsula el acceso al Record para
   * evitar el `?? 0` redundante en plantilla que el compilador AOT marca.)
   */
  serialCountByStatus(status: string): number {
    return this.serialSummary().by_status[status] ?? 0;
  }

  /**
   * Carga el resumen de seriales del producto. Solo aplica a productos
   * serializados en modo edición (requiere productId). No-op en creación o si
   * el producto no es serializado; el modal (changed) la vuelve a invocar tras
   * cualquier alta/edición/eliminación/carga masiva exitosa.
   */
  loadSerialSummary(): void {
    if (!this.isSerialized || this.productId == null) return;
    this.serialNumbersService
      .summary({ product_id: this.productId })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (summary) => this.serialSummary.set(summary),
        error: () => {
          // Silencioso: el resumen es informativo; el gestor maneja sus errores.
          this.serialSummary.set({
            total: 0,
            by_status: {},
            warranty_expired: 0,
            warranty_expiring_soon: 0,
          });
        },
      });
  }
  // ------------------------------------------------------------- QUI-651
  /**
   * Estaciones de KDS de la tienda, para el selector del plato preparado.
   *
   * Se cargan reactivamente cuando la tienda es restaurante o el producto es de tipo preparado.
   */
  readonly kdsStations = signal<KdsStation[]>([]);

  readonly kdsStationOptions = computed<SelectorOption[]>(() => [
    { value: null as any, label: 'KDS por defecto de la tienda' },
    ...this.kdsStations()
      .filter((s) => s.is_active)
      .map((s) => ({
        value: s.id,
        label: s.is_default ? `${s.name} (por defecto)` : s.name,
      })),
  ]);

  /**
   * El campo de estación solo aplica a platos preparados: el fire excluye
   * explícitamente todo lo que no sea `prepared`.
   * Reactive computed signal para compatibilidad total con Angular Zoneless.
   */
  readonly isPreparedProduct = computed<boolean>(() => {
    this.formUpdateTrigger();
    return this.productForm?.get('product_type')?.value === 'prepared';
  });

  /** Opciones de «Entrega por KDS» (QUI-1278) e «Incluir en la comanda» (QUI-1518). */
  readonly kdsDeliveryOptions: SelectorOption[] = [
    { value: 'inherit', label: 'Según la tienda' },
    { value: 'yes', label: 'Sí' },
    { value: 'no', label: 'No' },
  ];

  /**
   * QUI-1278 — aplica a productos físicos que no se preparan (ni servicio ni
   * insumo puro) en tiendas restaurante, y también a un preparado (punto 15):
   * solo cuenta cuando se vende de su inventario; si va a cocina a prepararse
   * sigue su flujo de siempre.
   */
  private readonly deliversFromKitchen = computed<boolean>(() => {
    this.formUpdateTrigger();
    if (!this.isRestaurant()) return false;
    if (this.isPureIngredient()) return false;
    const type = this.productForm?.get('product_type')?.value;
    return type === 'physical' || type === 'prepared';
  });

  /** «Entrega por KDS»: con pantalla (Virtual e Híbrida). */
  readonly showKdsDeliveryField = computed<boolean>(
    () => this.deliversFromKitchen() && !this.isPhysicalKitchen(),
  );

  /** QUI-1518 — «Incluir en la comanda»: donde se imprime (Física e Híbrida). */
  readonly showPaperDeliveryField = computed<boolean>(
    () =>
      this.deliversFromKitchen() &&
      (this.isPhysicalKitchen() || this.isHybridKitchen()),
  );

  /**
   * Estación: platos preparados, o un físico que puede salir por el KDS o por la
   * comanda de esa estación (alguna de las dos opciones visibles no es «No»).
   */
  readonly showKdsStationField = computed<boolean>(() => {
    this.formUpdateTrigger();
    if (this.isPhysicalKitchen() || this.kdsStationOptions().length === 0) return false;
    if (this.isPreparedProduct()) return true;
    const allows = (field: 'kds_delivery' | 'paper_delivery') =>
      this.productForm?.get(field)?.value !== 'no';
    return (
      (this.showKdsDeliveryField() && allows('kds_delivery')) ||
      (this.showPaperDeliveryField() && allows('paper_delivery'))
    );
  });

  private isLoadingStations = false;
  private loadKdsStations(): void {
    if (this.isLoadingStations || this.kdsStations().length > 0) return;
    this.isLoadingStations = true;
    this.kdsStationsService
      .loadStations()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (stations) => {
          this.kdsStations.set(stations);
          this.isLoadingStations = false;
        },
        // Silencioso: sin estaciones el selector no se muestra y el plato cae en el
        // KDS por defecto, que es el comportamiento correcto.
        error: () => {
          this.isLoadingStations = false;
        },
      });
  }

}
