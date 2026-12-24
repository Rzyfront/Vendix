import { Component, DestroyRef, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { customerDisplayName } from '../../../../../../shared/utils/customer-display-name.util';
import { FormArray, FormBuilder, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { Subject, debounceTime, distinctUntilChanged, switchMap, of, catchError, map, merge, timer } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { environment } from '../../../../../../../environments/environment';
import {
  Quotation,
  QuotationDestination,
  QuotationProfileCatalogEntry,
  QuotationFormSaveDto,
} from '../../interfaces/quotation.interface';
import { QuotationsService } from '../../services/quotations.service';
import { InvoiceProfileService } from '../../../invoicing/services/invoice-profile.service';
import type { InvoiceProfileCatalogEntry } from '../../../invoicing/services/invoice-profile.service';
import type { ContractQuotationEconomicSnapshot } from '../../interfaces/quotation-contract-economics.interface';
import { QuotationProfilesService } from '../../services/quotation-profiles.service';
import type { QuotationProfile, QuotationProfileConfig } from '../../interfaces/quotation-profile.interface';
import { PosProductService, Product } from '../../../pos/services/pos-product.service';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { TextareaComponent } from '../../../../../../shared/components/textarea/textarea.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { CustomerAddressPickerComponent, CustomerAddressPickerAddress } from '../../../../../../shared/components/customer-address-picker/customer-address-picker.component';
import { CustomerLocationsService } from '../../../../../../shared/services/customer-locations.service';
import {
  buildCustomerEstablishmentRows,
  CustomerEstablishmentRow,
  CustomerWithEstablishmentsLike,
  establishmentSummary,
  EstablishmentLike,
} from '../../../../../../shared/utils/customer-establishment-rows.util';
import type { PriceTier, ProductPriceTierOverride } from '../../../price-tiers/interfaces/price-tier.interface';
import { PriceTierCacheService } from '../../../price-tiers/services/price-tier-cache.service';
import { PriceTierSelectorComponent } from '../../../price-tiers/components/price-tier-selector/price-tier-selector.component';
import { PriceResolverService } from '../../../../../../shared/services/pricing';
import { applyServicePriceFactor } from '../../../../../../shared/utils/service-rules.util';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { toLocalDateString } from '../../../../../../shared/utils/date.util';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { parsePercentScaled } from '../../../../../../core/utils/invoice-profile-config.contract';
import {
  estimateNetBase,
  parseTaxRateFraction,
} from '../../../products/utils/product-tax-inclusive.util';
import { AppImageDirective } from '../../../../../../shared/directives/app-image.directive';

/**
 * Tasa de una línea para el ESTIMADO del modal (P1-1). El impuesto real lo
 * resuelve el backend al guardar (`quotation-line-tax.util.ts`); aquí sólo se
 * replica el signo: lo incluido se despeja del precio, lo agregado se suma.
 */
interface QuotationLineTaxEntry {
  rate: number;
  inclusive: boolean;
  /** `iva`, `inc`, … — `null` en línea libre (sin categoría que lo afirme). */
  type: string | null;
}

/** Tasas del producto con la misma cadena que el backend: asignación ?? tasa. */
function taxEntriesFromAssignments(assignments: any[] | null | undefined): QuotationLineTaxEntry[] {
  const entries: QuotationLineTaxEntry[] = [];
  for (const assignment of assignments ?? []) {
    const category = assignment?.tax_categories;
    for (const taxRate of category?.tax_rates ?? []) {
      const rate = parseTaxRateFraction(taxRate?.rate);
      if (rate <= 0) continue;
      entries.push({
        rate,
        inclusive: !!(assignment?.is_inclusive ?? taxRate?.is_inclusive ?? false),
        type: category?.tax_type ?? 'iva',
      });
    }
  }
  return entries;
}

@Component({
  selector: 'app-quotation-form-modal',
  standalone: true,
  imports: [
    AppImageDirective,
    ReactiveFormsModule,
    ModalComponent,
    ButtonComponent,
    InputComponent,
    TextareaComponent,
    IconComponent,
    CurrencyPipe,
    PriceTierSelectorComponent,
    CustomerAddressPickerComponent,
  ],
  template: `
    <app-modal
      [isOpen]="true"
      [title]="modalTitle()"
      size="lg"
      (cancel)="onClose()"
    >
      <div class="p-4">
        <form [formGroup]="form" class="space-y-4">

          <!-- B.2: Destino fijo al crear; bloqueado al editar (ADR-01) -->
          <div class="space-y-1">
            <label class="text-sm font-medium text-text-primary" for="quotation-destination">
              Destino
              @if (isEditMode()) {
                <span class="text-xs" style="color: var(--color-text-secondary);">(fijo, no editable)</span>
              }
            </label>
            <select
              id="quotation-destination"
              formControlName="destination"
              class="w-full rounded-md border px-3 py-2 text-sm"
              style="border-color: var(--color-border); background: var(--color-surface); color: var(--color-text-primary); font-size: 16px;"
            >
              @for (opt of destinationOptions; track opt.value) {
                <option [value]="opt.value">{{ opt.label }}</option>
              }
            </select>
          </div>

          <!-- B.2 (FB-03/FB-05): Selector de perfil opcional; vacio = desde cero -->
          <div class="space-y-1">
            <label class="text-sm font-medium text-text-primary" for="quotation-profile">
              Perfil de cotización (opcional)
              @if (isEditMode()) {
                <span class="text-xs" style="color: var(--color-text-secondary);">(fijo, no editable)</span>
              }
            </label>
            @if (profilesLoading()) {
              <p class="text-xs" style="color: var(--color-text-secondary);">Cargando perfiles…</p>
            } @else if (profilesError()) {
              <p class="text-xs" style="color: var(--color-text-secondary);">
                Catálogo de perfiles no disponible — cotizando desde cero.
              </p>
            } @else {
              <select
                id="quotation-profile"
                formControlName="profile_id"
                class="w-full rounded-md border px-3 py-2 text-sm"
                style="border-color: var(--color-border); background: var(--color-surface); color: var(--color-text-primary); font-size: 16px;"
                (change)="onProfileSelect($event)"
              >
                <option value="">Sin perfil — cotizar desde cero</option>
                @if (savedProfileFallback(); as savedProfile) {
                  <option [value]="savedProfile.id">{{ savedProfile.label }}</option>
                }
                @for (profile of quotationProfiles(); track profile.id) {
                  <option [value]="profile.id">
                    {{ profile.name }}{{ profile.is_default ? ' (predeterminado)' : '' }}
                  </option>
                }
              </select>
              @if (selectedProfile()) {
                <p class="text-xs" style="color: var(--color-text-secondary);">
                  Configuración vigente del perfil como referencia; no modifica líneas ni total.
                </p>
                @if (selectedProfileDetail(); as profileDetail) {
                  <div class="rounded-md border p-2 text-xs" style="border-color: var(--color-border); color: var(--color-text-secondary);">
                    <p>Versión {{ profileDetail.current_version }} · Vigencia {{ profileDetail.current_config?.validity_days ?? 'No configurada' }} días</p>
                    <p>Perfil de condiciones comerciales; no define la gravabilidad del contrato.</p>
                  </div>
                }
              }
            }
          </div>

          @if (form.getRawValue().destination === 'contract') {
            <section class="space-y-3 rounded-md border p-3" style="border-color: var(--color-border);">
              <h3 class="font-semibold">Economía contractual · AIU</h3>
              <label class="block text-sm font-medium" for="invoice-profile">Perfil de facturación AIU</label>
              <select id="invoice-profile" [value]="invoiceProfileId() ?? ''" (change)="onInvoiceProfileSelect($event)"
                class="w-full rounded-md border px-3 py-2 text-sm" style="border-color: var(--color-border); background: var(--color-surface); color: var(--color-text-primary); font-size: 16px;">
                <option value="">Selecciona un perfil AIU</option>
                @if (frozenInvoiceProfile(); as frozen) {
                  @if (showFrozenProfileOption()) {
                    <option [value]="frozen.profile_id">{{ frozen.name }} · versión congelada {{ frozen.version }}</option>
                  }
                }
                @for (profile of invoiceProfiles(); track profile.id) {
                  <option [value]="profile.id">{{ profile.name }} · v{{ profile.current_version }}{{ profile.is_default ? ' (predeterminado)' : '' }}</option>
                }
              </select>
              @if (invoiceProfileLoading()) { <p class="text-xs">Cargando perfiles AIU…</p> }
              @if (invoiceProfileError()) { <p role="alert" class="text-xs text-red-600">No se pudo cargar el catálogo AIU. <button type="button" class="underline" (click)="loadInvoiceProfileCatalog(true)">Reintentar</button></p> }
              @if (frozenInvoiceProfile(); as frozen) {
                <p class="text-xs">Configuración congelada: {{ frozen.name }} · versión {{ frozen.version }}. <button type="button" class="underline" (click)="useCurrentInvoiceProfile()">Usar versión vigente</button></p>
              }
              @if (selectedInvoiceProfileConfig(); as config) {
                <p class="text-xs" style="color: var(--color-text-secondary);">Sólo referencia · A/I/U {{ config.aiu?.components?.administracion }}% / {{ config.aiu?.components?.imprevistos }}% / {{ config.aiu?.components?.utilidad }}%; base {{ config.aiu?.components_basis }}; gravabilidad {{ config.aiu?.regime }}. Edita esta configuración en Facturación → Perfiles.</p>
              }
              <app-textarea label="Objeto del contrato" formControlName="contract_object" [control]="form.get('contract_object')" [rows]="2" placeholder="Objeto acordado con el cliente..."></app-textarea>
              <app-input label="Fecha de vencimiento acordada" type="date" formControlName="due_date" [control]="form.get('due_date')"></app-input>
              @if (creditDueDateRequired() && !form.get('due_date')?.value) {
                <p class="text-xs" style="color: var(--color-text-secondary);">Este perfil requiere acordar la fecha de vencimiento antes de enviar la cotización.</p>
              }
              @if (aiuInputRequired()) {
                <app-input label="Valor AIU acordado" type="number" min="0" formControlName="aiu_value" [control]="form.get('aiu_value')"></app-input>
              }
              <p class="text-xs">Las líneas siguientes son costos directos netos. Impuestos y AIU los determina el servidor con el perfil elegido.</p>
              @if (previewPending()) { <p role="status">Actualizando cálculo fiscal…</p> }
              @if (previewError(); as message) { <div role="alert" class="text-sm text-red-600">{{ message }} <button type="button" class="underline" (click)="requestContractPreview()">Reintentar</button></div> }
              @if (contractPreview(); as preview) {
                <div class="space-y-1 rounded bg-background p-2 text-sm">
                  <p>Perfil congelado {{ preview.invoice_profile.name }} · v{{ preview.invoice_profile.version }}</p>
                  @for (line of preview.invoice_lines; track $index) {
                  <p class="flex justify-between text-xs"><span>{{ line.description || line.bucket }} · {{ line.quantity }} × {{ money(line.unit_price) | currency:2 }}</span><span>{{ line.bucket }}</span></p>
                  }
                  <p class="flex justify-between"><span>Costo directo</span><strong>{{ money(preview.direct_cost) | currency:2 }}</strong></p>
                  <p class="flex justify-between"><span>AIU</span><strong>{{ money(preview.aiu_value) | currency:2 }}</strong></p>
                  <p class="flex justify-between"><span>Base gravable AIU</span><strong>{{ money(preview.calculation.aiu?.taxable_base) | currency:2 }}</strong></p>
                  <p class="flex justify-between"><span>Base total</span><strong>{{ money(preview.calculation.totals.gross_subtotal) | currency:2 }}</strong></p>
                  <p class="flex justify-between"><span>Impuestos</span><strong>{{ money(preview.calculation.totals.tax_amount) | currency:2 }}</strong></p>
                  <p class="flex justify-between font-bold"><span>Total</span><strong>{{ money(preview.calculation.totals.total_amount) | currency:2 }}</strong></p>
                </div>
              }
            </section>
          }

          <!-- Customer Search -->
          <div class="space-y-1">
            <label class="text-sm font-medium text-text-primary">Cliente @if (form.get('destination')?.value === 'contract') { (obligatorio) } @else { (opcional) }</label>

            @if (selectedCustomer()) {
              <div class="flex items-center justify-between rounded-md px-3 py-2 text-sm"
                   style="background: var(--color-background); border: 1px solid var(--color-border);">
                <span>{{ displayName(selectedCustomer()) }}</span>
                @if (!customerLocked()) {
                <button
                  type="button"
                  aria-label="Quitar cliente"
                  class="flex items-center justify-center rounded-md transition-colors"
                  style="min-width: 44px; min-height: 44px; color: var(--color-text-secondary);"
                  (click)="removeCustomer()"
                >
                  <app-icon name="x" [size]="16"></app-icon>
                </button>
                }
              </div>
            } @else {
              <div class="relative">
                <input
                  type="text"
                  class="w-full rounded-md border px-3 py-2 text-sm"
                  style="border-color: var(--color-border); background: var(--color-surface); color: var(--color-text-primary); font-size: 16px;"
                  placeholder="Buscar cliente..."
                  [value]="customerSearchTerm()"
                  (input)="onCustomerSearchInput($event)"
                />
                @if (customerResults().length > 0) {
                  <div
                    role="listbox"
                    class="absolute left-0 right-0 top-full z-10 max-h-[200px] overflow-y-auto rounded-b-md border border-t-0 shadow-sm"
                    style="background: var(--color-surface); border-color: var(--color-border);"
                  >
                    @for (row of customerRows(); track row.key) {
                      @let customer = row.customer;
                      <button
                        type="button"
                        role="option"
                        class="w-full cursor-pointer px-3 py-2 text-left text-sm transition-colors hover:opacity-80"
                        style="color: var(--color-text-primary);"
                        (click)="selectCustomerRow(row)"
                      >
                        {{ displayName(customer) }}
                        @if (customer.email) {
                          <span class="ml-1" style="color: var(--color-text-secondary);">- {{ customer.email }}</span>
                        }
                        @if (row.establishment; as establishment) {
                          <!-- Una línea por establecimiento del cliente -->
                          <span class="flex min-w-0 items-center gap-1 text-xs text-text-primary">
                            <app-icon name="map-pin" [size]="12" color="var(--color-primary)"></app-icon>
                            <span class="truncate">{{ establishmentText(establishment) }}</span>
                            @if (establishment.is_primary) {
                              <span class="shrink-0 rounded-full border border-primary/25 bg-primary/10 px-2 font-semibold text-primary-on-tint">Principal</span>
                            }
                          </span>
                        }
                      </button>
                    }
                  </div>
                }
              </div>
            }
            @if (customerRequiredError()) {
              <p class="text-xs text-red-600">Selecciona un cliente para cotizar un contrato.</p>
            }
          </div>

          <!-- Customer location -->
          @if (selectedCustomer() && customerLocations().length > 0) {
            <div class="space-y-1">
              <label class="text-sm font-medium text-text-primary">Ubicación / establecimiento</label>
              <app-customer-address-picker
                [addresses]="customerLocations()"
                [selectedAddressId]="selectedLocationId()"
                [showAddNew]="false"
                [showEditLink]="false"
                [compact]="true"
                (addressSelected)="selectedLocationId.set($event)"
              ></app-customer-address-picker>
            </div>
          }

          <!-- Valid Until -->
          <app-input
            label="Válida hasta"
            type="date"
            formControlName="valid_until"
            [control]="form.get('valid_until')"
          ></app-input>

          <!-- Product Search -->
          <div class="space-y-1">
            <label class="text-sm font-medium text-text-primary">Agregar producto</label>
            <div class="relative">
              <input
                type="text"
                class="w-full rounded-md border px-3 py-2 text-sm"
                style="border-color: var(--color-border); background: var(--color-surface); color: var(--color-text-primary); font-size: 16px;"
                placeholder="Buscar producto..."
                [value]="productSearchTerm()"
                (input)="onProductSearchInput($event)"
              />
              @if (productResults().length > 0) {
                <div
                  role="listbox"
                  class="absolute left-0 right-0 top-full z-10 max-h-[200px] overflow-y-auto rounded-b-md border border-t-0 shadow-sm"
                  style="background: var(--color-surface); border-color: var(--color-border);"
                >
                  @for (product of productResults(); track product.id) {
                    <button
                      type="button"
                      role="option"
                      class="w-full cursor-pointer px-3 py-2 text-left text-sm transition-colors hover:opacity-80"
                      style="color: var(--color-text-primary);"
                      (click)="addProduct(product)"
                    >
                      <div class="flex items-center gap-2">
                        @if (product.image_url) {
                          <img [appImage]="product.image_url" display="112px" class="w-8 h-8 rounded object-cover flex-shrink-0" />
                        }
                        <div class="min-w-0 flex-1">
                          <span class="truncate block">{{ product.name }}</span>
                          <span class="text-xs" style="color: var(--color-text-secondary);">
                            {{ product.price | currency }}
                            @if (product.has_variants) {
                              · {{ product.product_variants.length }} variantes
                            }
                          </span>
                        </div>
                      </div>
                    </button>
                  }
                </div>
              }
            </div>
            <button
              type="button"
              class="mt-2 w-full cursor-pointer rounded-md border border-dashed px-3 py-2 text-sm transition-colors hover:opacity-80"
              style="border-color: var(--color-border); color: var(--color-text-secondary);"
              (click)="addCustomLine()"
            >
              + Línea personalizada (sin producto)
            </button>
          </div>

          <!-- Variant Selection -->
          @if (pendingVariantProduct()) {
            <div class="rounded-md border p-3 space-y-2" style="border-color: var(--color-border); background: var(--color-background);">
              <div class="flex items-center justify-between">
                <span class="text-sm font-medium" style="color: var(--color-text-primary);">
                  Seleccionar variante de {{ pendingVariantProduct()!.name }}
                </span>
                <button type="button" aria-label="Cancelar selección"
                  class="flex items-center justify-center rounded-md transition-colors"
                  style="min-width: 44px; min-height: 44px; color: var(--color-text-secondary);"
                  (click)="cancelVariantSelection()">
                  <app-icon name="x" [size]="16"></app-icon>
                </button>
              </div>
              <div class="space-y-1 max-h-[200px] overflow-y-auto">
                @for (variant of pendingVariantProduct()!.product_variants; track variant.id) {
                  @if (variant.is_active) {
                    <button type="button"
                      class="w-full cursor-pointer px-3 py-2 text-left text-sm rounded transition-colors hover:opacity-80"
                      style="color: var(--color-text-primary); border: 1px solid var(--color-border);"
                      (click)="selectVariant(variant)">
                      <div class="flex items-center justify-between">
                        <div>
                          <span class="font-medium">
                            {{ getVariantLabel(variant) }}
                          </span>
                          @if (variant.sku) {
                            <span class="text-xs ml-1" style="color: var(--color-text-secondary);">SKU: {{ variant.sku }}</span>
                          }
                        </div>
                        <span class="font-mono text-sm">
                          {{ (variant.price_override ?? pendingVariantProduct()!.price) | currency }}
                        </span>
                      </div>
                    </button>
                  }
                }
              </div>
            </div>
          }

          <!-- Items List -->
          @if (itemsArray.length > 0) {
            <div class="space-y-2">
              <label class="text-sm font-medium text-text-primary">{{ isContractMode() ? 'Costos directos' : 'Productos' }} ({{ itemsArray.length }})</label>

              <div formArrayName="items" class="space-y-1">
                @for (itemGroup of itemsArray.controls; track $index; let i = $index) {
                  <div
                    [formGroupName]="i"
                    class="flex items-center gap-2 rounded-md border p-2"
                    style="border-color: var(--color-border);"
                  >
                    <div class="flex min-w-0 flex-1 flex-col gap-1">
                      @if (isCustomLine(itemGroup)) {
                        <input
                          type="text"
                          formControlName="product_name"
                          placeholder="Concepto de la línea..."
                          class="w-full rounded border px-2 py-1 text-sm"
                          style="border-color: var(--color-border); background: var(--color-surface); color: var(--color-text-primary); font-size: 16px;"
                        />
                      } @else {
                        <span class="truncate text-sm font-medium" style="color: var(--color-text-primary);">
                          {{ itemGroup.get('product_name')?.value }}
                        </span>
                      }
                      @if (itemGroup.get('variant_sku')?.value) {
                        <span class="text-xs" style="color: var(--color-text-secondary);">
                          {{ itemGroup.get('variant_sku')?.value }}
                        </span>
                      }
                      @if (!isContractMode() && !isCustomLine(itemGroup) && taxLabel(itemGroup)) {
                        <span class="text-xs" style="color: var(--color-text-secondary);">
                          {{ taxLabel(itemGroup) }}
                        </span>
                      }
                      @if (!isContractMode() && canShowTierSelector(asFormGroup(itemGroup))) {
                        <div class="mt-0.5">
                          <app-price-tier-selector
                            [tiers]="visibleTiersForItem(asFormGroup(itemGroup))"
                            [selectedTierId]="getItemTierId(asFormGroup(itemGroup))"
                            [unitsPerPackage]="getItemUnitsPerPackage(asFormGroup(itemGroup))"
                            (selectedTierIdChange)="onTierChange(i, $event)"
                          ></app-price-tier-selector>
                        </div>
                      } @else if (!isContractMode() && itemGroup.get('applied_price_tier_name')?.value) {
                        <span
                          class="inline-flex items-center px-1 py-0.5 rounded text-[10px] font-semibold bg-amber-100 text-amber-800 w-fit"
                        >
                          {{ itemGroup.get('applied_price_tier_name')?.value }}
                        </span>
                      }
                    </div>

                    <div class="flex items-center gap-2">
                      <input
                        type="number"
                        formControlName="quantity"
                        min="1"
                        class="w-[60px] rounded border px-2 py-1 text-center text-sm"
                        style="border-color: var(--color-border); background: var(--color-surface); color: var(--color-text-primary); font-size: 16px;"
                        (change)="recalculateItem(i)"
                      />

                      @if (isCustomLine(itemGroup) || isContractMode()) {
                        <input
                          type="number"
                          formControlName="unit_price"
                          min="0"
                          [attr.aria-label]="isContractMode() ? 'Costo directo unitario' : 'Precio unitario'"
                          class="w-[100px] rounded border px-2 py-1 text-sm"
                          style="border-color: var(--color-border); background: var(--color-surface); color: var(--color-text-primary); font-size: 16px;"
                          (change)="recalculateItem(i)"
                        />
                        @if (isContractMode()) {
                          <input type="number" formControlName="discount_amount" min="0"
                            aria-label="Descuento del costo directo"
                            class="w-[90px] rounded border px-2 py-1 text-sm"
                            style="border-color: var(--color-border); background: var(--color-surface); color: var(--color-text-primary); font-size: 16px;"
                            (change)="recalculateItem(i)" />
                        }
                        @if (!isContractMode()) {
                        <span class="flex items-center gap-1 whitespace-nowrap text-xs" style="color: var(--color-text-secondary);">
                          <input
                            type="number"
                            [value]="customTaxPercent(itemGroup)"
                            min="0"
                            max="100"
                            class="w-[56px] rounded border px-1 py-1 text-center text-xs"
                            style="border-color: var(--color-border); background: var(--color-surface); color: var(--color-text-primary); font-size: 16px;"
                            (change)="onCustomTaxChange(i, $event)"
                          />% imp.
                        </span>
                        }
                      } @else {
                        <span class="whitespace-nowrap text-xs" style="color: var(--color-text-secondary);">
                          {{ itemGroup.get('unit_price')?.value | currency }}
                        </span>
                      }

                      @if (!isContractMode()) {
                      <span class="whitespace-nowrap font-mono text-sm font-semibold" style="color: var(--color-text-primary);">
                        {{ itemGroup.get('line_final_total')?.value | currency }}
                      </span>
                      }

                      <button
                        type="button"
                        aria-label="Eliminar item"
                        class="flex items-center justify-center rounded-md transition-colors"
                        style="min-width: 44px; min-height: 44px; color: var(--color-destructive);"
                        (click)="removeItem(i)"
                      >
                        <app-icon name="trash-2" [size]="16"></app-icon>
                      </button>
                    </div>
                  </div>
                }
              </div>

              @if (!isContractMode()) {
              <div class="mt-2 border-t-2 pt-3 space-y-1"
                   style="border-color: var(--color-border); color: var(--color-text-primary);">
                <div class="flex justify-between text-sm">
                  <span style="color: var(--color-text-secondary);">Subtotal</span>
                  <span class="font-mono">{{ subtotalAmount() | currency }}</span>
                </div>
                @if (discountAmount() > 0) {
                  <div class="flex justify-between text-sm">
                    <span style="color: var(--color-text-secondary);">Descuento</span>
                    <span class="font-mono">-{{ discountAmount() | currency }}</span>
                  </div>
                }
                @if (taxAmount() > 0) {
                  <div class="flex justify-between text-sm">
                    <span style="color: var(--color-text-secondary);">Impuestos (estimado)</span>
                    <span class="font-mono">{{ taxAmount() | currency }}</span>
                  </div>
                }
                <div class="flex justify-between text-base font-bold">
                  <span>Total</span>
                  <span class="font-mono">{{ grandTotal() | currency }}</span>
                </div>
              </div>
              }
            </div>
          }

          <!-- Notes -->
          <app-textarea
            label="Notas"
            formControlName="notes"
            [control]="form.get('notes')"
            [rows]="2"
            placeholder="Notas visibles para el cliente..."
          ></app-textarea>

          <app-textarea
            label="Notas internas"
            formControlName="internal_notes"
            [control]="form.get('internal_notes')"
            [rows]="2"
            placeholder="Notas internas del equipo..."
          ></app-textarea>

          <app-textarea
            label="Términos y condiciones"
            formControlName="terms_and_conditions"
            [control]="form.get('terms_and_conditions')"
            [rows]="2"
            placeholder="Condiciones de la cotización..."
          ></app-textarea>
        </form>
      </div>

      <!-- Footer -->
      <div slot="footer">
        <div class="flex items-center justify-end gap-3 rounded-b-xl border-t p-3"
             style="background: var(--color-background); border-color: var(--color-border);">
          <app-button variant="outline" [disabled]="isSaving()" (clicked)="onClose()">
            Cancelar
          </app-button>
          <app-button
            variant="primary"
            (clicked)="onSave()"
            [disabled]="itemsArray.length === 0 || isSaving()"
            [loading]="isSaving()"
          >
            {{ quotation() ? 'Actualizar' : 'Crear' }} Cotización
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class QuotationFormModalComponent implements OnInit {
  displayName(c: { first_name?: string | null; last_name?: string | null; legal_name?: string | null } | null | undefined): string {
    return customerDisplayName(c, 'Cliente');
  }

  /** Input: existing quotation for edit mode, null for create mode */
  readonly quotation = input<Quotation | null>(null);
  readonly initialDestination = input<QuotationDestination>('sale');
  readonly saving = input(false);
  /**
   * QUI-1218 · Customer preselected in create mode (quotation from the CRM
   * inbox). Ignored when editing: the quotation brings its own customer.
   */
  readonly initialCustomer = input<{ id: number; first_name?: string | null; last_name?: string | null } | null>(null);
  /** QUI-1218 · From the inbox the customer is the conversation's: it cannot be removed or changed. */
  readonly customerLocked = input(false);

  /** Output: emits the DTO when the user clicks save */
  readonly save = output<QuotationFormSaveDto>();

  /** Output: emits when the user wants to close the modal */
  readonly close = output<void>();

  private readonly fb = inject(FormBuilder);
  private readonly destroyRef = inject(DestroyRef);
  private readonly http = inject(HttpClient);
  private readonly posProductService = inject(PosProductService);
  private readonly priceTierCache = inject(PriceTierCacheService);
  private readonly priceResolver = inject(PriceResolverService);
  private readonly authFacade = inject(AuthFacade);
  private readonly quotationsService = inject(QuotationsService);
  private readonly profilesService = inject(QuotationProfilesService);
  private readonly invoiceProfileService = inject(InvoiceProfileService);
  private readonly customerLocationsService = inject(CustomerLocationsService);
  private readonly apiUrl = environment.apiUrl;

  /** Active tiers loaded once when the modal opens (if user has permission). */
  readonly availableTiers = signal<PriceTier[]>([]);
  /** Per-product overrides cache (product_id → rows). */
  readonly productOverrides = signal<Record<number, ProductPriceTierOverride[]>>({});
  /** Snapshot of the product per item, used by the resolver when recomputing. */
  private readonly itemProductCache = new Map<number, Product>();

  readonly canApplyPricingTier = computed(() =>
    this.authFacade.userPermissions().includes('store:products:apply_pricing_tier') ||
    this.authFacade.userRoles().includes('super_admin') ||
    this.authFacade.userRoles().includes('SUPER_ADMIN'),
  );

  /** Reactive form */
  readonly form: FormGroup = this.fb.group({
    // B.2: destino fijo al crear (default `sale`); bloqueado en edicion (ADR-01).
    destination: ['sale' as QuotationDestination],
    // B.2: perfil opcional; '' = sin perfil (cotizar desde cero). String en el
    // <select> nativo, convertido a number|undefined al guardar (FB-05).
    profile_id: [''],
    valid_until: [''],
    notes: [''],
    internal_notes: [''],
    terms_and_conditions: [''],
    contract_object: ['', [Validators.maxLength(4900)]],
    due_date: [''],
    aiu_value: [null as number | null],
    items: this.fb.array([]),
  });

  /**
   * B.2 (FB-03): catalogo de perfiles activos para el selector.
   * Vacio + `profilesError` cuando el endpoint no existe (B.1 en curso) o falla:
   * el formulario sigue operando sin perfil — degradacion, no bloqueo.
   */
  readonly quotationProfiles = signal<QuotationProfileCatalogEntry[]>([]);
  readonly profilesLoading = signal(false);
  readonly profilesError = signal(false);
  /** Perfil elegido (para aviso de precarga); null = cotizar desde cero. */
  readonly selectedProfile = signal<QuotationProfileCatalogEntry | null>(null);
  readonly selectedProfileDetail = signal<QuotationProfile | null>(null);
  readonly invoiceProfiles = signal<InvoiceProfileCatalogEntry[]>([]);
  readonly invoiceProfileLoading = signal(false);
  readonly invoiceProfileError = signal(false);
  readonly invoiceProfileId = signal<number | null>(null);
  private readonly invoiceProfileExplicitlyChanged = signal(false);
  readonly liveInvoiceProfile = signal<any>(null);
  readonly contractPreview = signal<ContractQuotationEconomicSnapshot | null>(null);
  readonly previewPending = signal(false);
  readonly previewError = signal<string | null>(null);
  readonly frozenInvoiceProfile = computed(() => this.quotation()?.contract_economic_snapshot?.invoice_profile ?? null);
  readonly showFrozenProfileOption = computed(() => {
    const frozen = this.frozenInvoiceProfile();
    return !!frozen && !this.invoiceProfiles().some((profile) => profile.id === frozen.profile_id);
  });
  readonly selectedInvoiceProfileConfig = computed(() => {
    const frozen = this.frozenInvoiceProfile();
    if (frozen && frozen.profile_id === this.invoiceProfileId() && !this.invoiceProfileExplicitlyChanged()) return frozen.config;
    return this.liveInvoiceProfile()?.current_config ?? null;
  });
  readonly aiuInputRequired = computed(() => {
    const aiu = this.selectedInvoiceProfileConfig()?.aiu;
    const totalScaled = (Object.values(aiu?.components ?? {}) as unknown[]).reduce<number>(
      (sum, value) => sum + (parsePercentScaled(value) ?? 0),
      0,
    );
    return aiu?.components_basis === 'aiu' || (aiu?.accounting_model === 'no_sumada' && totalScaled === 10_000);
  });
  readonly creditDueDateRequired = computed(() => this.selectedInvoiceProfileConfig()?.dian?.payment_method_code === '2');
  private profileRequestId = 0;
  readonly customerRequiredError = signal(false);
  readonly savedProfileFallback = computed(() => {
    const quotation = this.quotation();
    const profileId = quotation?.profile_id;
    if (profileId == null || this.quotationProfiles().some((profile) => profile.id === profileId)) return null;
    return { id: profileId, label: `Perfil #${profileId} (guardado)` };
  });

  /** Opciones de destino (valor fijo al crear, bloqueado al editar). */
  readonly destinationOptions: { value: QuotationDestination; label: string }[] = [
    { value: 'sale', label: 'Venta' },
    { value: 'contract', label: 'Contrato' },
    { value: 'other', label: 'Otro' },
  ];

  /** true en edicion: destino y perfil se muestran bloqueados (ADR-01). */
  readonly isEditMode = computed(() => this.quotation() !== null);

  /** Signals for search state */
  readonly customerSearchTerm = signal('');
  readonly customerResults = signal<any[]>([]);
  /** Resultados expandidos: una línea por establecimiento si el cliente tiene 2+. */
  readonly customerRows = computed(() =>
    buildCustomerEstablishmentRows<CustomerWithEstablishmentsLike>(
      this.customerResults(),
      this.customerSearchTerm(),
    ),
  );
  readonly selectedCustomer = signal<any>(null);
  /** Saved locations (shipping addresses) of the selected customer. */
  readonly customerLocations = signal<CustomerAddressPickerAddress[]>([]);
  readonly selectedLocationId = signal<number | null>(null);

  readonly productSearchTerm = signal('');
  readonly productResults = signal<any[]>([]);

  /** Variant selection */
  readonly pendingVariantProduct = signal<any>(null);
  readonly selectedVariantId = signal<number | null>(null);

  readonly isSaving = computed(() => this.saving() || this.submitPending());
  private readonly submitPending = signal(false);

  /** Summary signals — updated manually when items change */
  readonly subtotalAmount = signal(0);
  readonly discountAmount = signal(0);
  readonly taxAmount = signal(0);
  readonly grandTotal = signal(0);

  readonly modalTitle = computed(() =>
    this.quotation() ? 'Editar Cotización' : 'Nueva Cotización'
  );

  /** RxJS subjects for debounced search */
  private readonly customerSearch$ = new Subject<string>(); // LEGÍTIMO — debounceTime+switchMap customer search
  private readonly productSearch$ = new Subject<string>(); // LEGÍTIMO — debounceTime+switchMap product search
  private readonly contractPreview$ = new Subject<void>();
  private invoiceProfileRequestId = 0;

  get itemsArray(): FormArray {
    return this.form.get('items') as FormArray;
  }

  constructor() {
    // Load active tiers once. Permission gate keeps the request out for users
    // who would never see the selector anyway.
    if (this.canApplyPricingTier()) {
      this.priceTierCache
        .getActiveTiers()
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (tiers) => this.availableTiers.set(tiers || []),
          error: () => this.availableTiers.set([]),
        });
    }

    // Customer search with debounce
    this.customerSearch$
      .pipe(
        debounceTime(300),
        distinctUntilChanged(),
        switchMap((term) => {
          if (term.length < 2) return of([]);
          return this.http
            .get<any>(`${this.apiUrl}/store/customers?search=${term}&limit=5`)
            .pipe(
              catchError(() => of({ data: [] })),
            );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((res) => {
        const data = res?.data?.data || res?.data || res || [];
        this.customerResults.set(Array.isArray(data) ? data : []);
      });

    // Product search with debounce using PosProductService
    this.productSearch$
      .pipe(
        debounceTime(300),
        distinctUntilChanged(),
        switchMap((term) => {
          if (term.length < 2) return of([] as any[]);
          return this.posProductService.searchProducts({ query: term }, 1, 10).pipe(
            map((result: any) => result.products as any[]),
            catchError(() => of([] as any[])),
          );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((products) => {
        this.productResults.set(products);
      });

    this.contractPreview$
      .pipe(
        switchMap(() => timer(250).pipe(
          switchMap(() => {
            if (!this.isContractMode() || !this.canPreviewContract()) return of({ invalid: true as const });
            return this.quotationsService.previewContractEconomics(this.buildPreviewRequest()).pipe(
              map((snapshot) => ({ snapshot } as const)),
            catchError((error) => of({ error: extractApiErrorMessage(error) || 'No se pudo calcular la economía contractual. Revisa el perfil y los costos.' } as const)),
            );
          }),
        )),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((result) => {
        this.previewPending.set(false);
        this.contractPreview.set('snapshot' in result ? result.snapshot : null);
        this.previewError.set('error' in result ? result.error : null);
      });

    // B.2 (FB-03): catalogo de perfiles activos. Un 404/500 (B.1 en curso) no
    // bloquea: el formulario cotiza desde cero igual que hoy.
    this.profilesLoading.set(true);
    this.profilesService
      .getCatalog()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (profiles) => {
          const list = Array.isArray(profiles) ? profiles : [];
          // Defensa: si el backend trajera inactivos, solo activos al selector.
          const actives = list.filter((p) => !p.state || p.state === 'active');
          // El predeterminado primero para que precargue el caso comun.
          actives.sort((a, b) => Number(b.is_default ?? false) - Number(a.is_default ?? false));
          this.quotationProfiles.set(actives);
          this.profilesError.set(false);
          this.profilesLoading.set(false);
        },
        error: () => {
          this.quotationProfiles.set([]);
          this.profilesError.set(true);
          this.profilesLoading.set(false);
        },
      });

  }

  ngOnInit(): void {
    if (!this.quotation()) {
      this.form.patchValue({ destination: this.initialDestination() });
      const preset = this.initialCustomer();
      if (preset) {
        this.selectedCustomer.set(preset);
        this.loadCustomerLocations(preset.id, null);
      }
    }
    // Populate after Angular has bound the input; reading it in the constructor
    // observes only the input's default and silently opens edit as create.
    const q = this.quotation();
    if (q) {
      this.selectedCustomer.set(q.customer || (q.customer_id
        ? { id: q.customer_id, first_name: 'Cliente asociado', last_name: '' }
        : null));
      if (q.customer_id) {
        this.loadCustomerLocations(q.customer_id, q.customer_address_id ?? null, false);
      }
      this.form.patchValue({
        destination: (q.destination as QuotationDestination | undefined) || 'sale',
        profile_id: q.profile_id != null ? String(q.profile_id) : '',
        valid_until: q.valid_until ? q.valid_until.split('T')[0] : '',
        notes: q.notes || '',
        internal_notes: q.internal_notes || '',
        terms_and_conditions: q.terms_and_conditions || '',
        contract_object: q.contract_economic_snapshot?.contract_object ?? '',
        due_date: q.contract_economic_snapshot?.due_date ?? '',
        aiu_value: q.contract_economic_snapshot?.aiu_value != null
          ? Number(q.contract_economic_snapshot.aiu_value) : null,
      });
      this.invoiceProfileId.set(q.invoice_profile_id ?? q.contract_economic_snapshot?.invoice_profile.profile_id ?? null);
      // B.2 (ADR-01): destino y perfil fijos al crear — bloqueados al editar.
      this.form.get('destination')?.disable();
      this.form.get('profile_id')?.disable();

      q.quotation_items.forEach((item) => {
        const anyItem = item as any;
        this.itemsArray.push(this.createItemGroup({
          product_id: item.product_id || undefined,
          product_variant_id: item.product_variant_id || undefined,
          product_name: item.product_name,
          variant_sku: item.variant_sku || undefined,
          quantity: item.quantity,
          unit_price: Number(item.unit_price),
          discount_amount: Number(item.discount_amount),
          tax_rate: item.tax_rate ? Number(item.tax_rate) : 0,
          tax_amount_item: item.tax_amount_item ? Number(item.tax_amount_item) : 0,
          total_price: Number(item.total_price),
          applied_price_tier_id: anyItem.applied_price_tier_id ?? null,
          applied_price_tier_name: anyItem.applied_price_tier_name_snapshot ?? null,
          has_multiple_price_tiers: anyItem.product?.has_multiple_price_tiers === true,
          enabled_price_tier_ids: anyItem.product?.enabled_price_tier_ids ?? [],
          // packSize reconstruido desde el snapshot (stock_units_consumed / quantity).
          // El empaque ya no vive en el producto; se deriva de la tarifa aplicada.
          units_per_package: anyItem.stock_units_consumed && item.quantity
            ? Math.round(Number(anyItem.stock_units_consumed) / Number(item.quantity))
            : null,
          // Snapshot de la línea primero: es la escala con la que se cotizó.
          // El producto sólo entra si la línea es vieja y no la trae.
          price_unit_quantity:
            Number(
              anyItem.price_unit_quantity ??
                anyItem.product?.price_unit_quantity ??
                1,
            ) || 1,
          base_price: Number(anyItem.product?.base_price ?? item.unit_price),
          tax_entries: taxEntriesFromAssignments(anyItem.product?.product_tax_assignments),
        }));
      });
      // Re-estima cada línea con el flag incluido/agregado real: el
      // `tax_amount_item` guardado por cotizaciones viejas sumaba a ciegas.
      for (let i = 0; i < this.itemsArray.length; i++) this.recalculateItem(i);
      this.recalculateGrandTotal();
    }
    merge(
      this.form.get('destination')!.valueChanges,
      this.form.get('contract_object')!.valueChanges,
      this.form.get('due_date')!.valueChanges,
      this.form.get('aiu_value')!.valueChanges,
      this.itemsArray.valueChanges,
    ).pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => {
      if (this.isContractMode()) this.requestContractPreview();
      if (this.isContractMode()) this.loadInvoiceProfileCatalog();
    });
    if (this.isContractMode()) {
      this.loadInvoiceProfileCatalog();
      // Existing contracts display their frozen economics until the user edits an economic field.
      if (q?.contract_economic_snapshot) this.contractPreview.set(q.contract_economic_snapshot);
      if (!q?.contract_economic_snapshot) this.requestContractPreview();
    }
  }

  isContractMode(): boolean { return this.form.getRawValue().destination === 'contract'; }

  money(value: string | number | null | undefined): number { return Number(value ?? 0); }

  loadInvoiceProfileCatalog(force = false): void {
    if (force) { this.invoiceProfiles.set([]); this.invoiceProfileError.set(false); }
    if (this.invoiceProfileLoading() || this.invoiceProfiles().length > 0) return;
    this.invoiceProfileLoading.set(true);
    this.invoiceProfileService.catalog().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (response) => {
        // The catalog endpoint contains active profiles only; narrow it to
        // the AIU operation without inventing a `state` field it does not emit.
        const list = (response.data ?? []).filter((p) => p.operation_type === '09');
        this.invoiceProfiles.set(list);
        this.invoiceProfileError.set(false);
        this.invoiceProfileLoading.set(false);
        if (!this.isEditMode() && this.invoiceProfileId() == null && list.length) {
          const selectedDefault = list.find((p) => p.is_default === true);
          if (selectedDefault) {
            this.invoiceProfileId.set(selectedDefault.id);
            this.invoiceProfileExplicitlyChanged.set(true);
            this.loadInvoiceProfile(selectedDefault.id);
          }
        }
      },
      error: () => { this.invoiceProfileLoading.set(false); this.invoiceProfileError.set(true); },
    });
  }

  onInvoiceProfileSelect(event: Event): void {
    const id = Number((event.target as HTMLSelectElement).value) || null;
    this.invoiceProfileId.set(id);
    this.invoiceProfileExplicitlyChanged.set(true);
    this.liveInvoiceProfile.set(null);
    if (id != null) {
      if (this.frozenInvoiceProfile()?.profile_id === id) {
        this.invoiceProfileExplicitlyChanged.set(false);
        this.requestContractPreview();
        return;
      }
      this.loadInvoiceProfile(id);
    }
    this.requestContractPreview();
  }

  useCurrentInvoiceProfile(): void {
    const id = this.invoiceProfileId();
    if (id == null) return;
    this.invoiceProfileExplicitlyChanged.set(true);
    this.liveInvoiceProfile.set(null);
    this.loadInvoiceProfile(id);
  }

  private loadInvoiceProfile(id: number): void {
    const requestId = ++this.invoiceProfileRequestId;
    this.invoiceProfileService.getById(id).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (response) => {
        if (requestId !== this.invoiceProfileRequestId || this.invoiceProfileId() !== id) return;
        const profile = response.data;
        if (profile.state !== 'active' || profile.operation_type !== '09') {
          this.liveInvoiceProfile.set(null);
          this.requestContractPreview();
          return;
        }
        this.liveInvoiceProfile.set(profile);
        this.requestContractPreview();
      },
      error: () => {
        if (requestId !== this.invoiceProfileRequestId || this.invoiceProfileId() !== id) return;
        this.liveInvoiceProfile.set(null);
        this.requestContractPreview();
      },
    });
  }

  private canPreviewContract(): boolean {
    return this.invoiceProfileId() != null && !!this.selectedInvoiceProfileConfig() &&
      this.itemsArray.length > 0 && this.form.get('contract_object')!.valid &&
      (!this.aiuInputRequired() || this.form.get('aiu_value')!.value !== null && this.form.get('aiu_value')!.value !== '');
  }

  private buildPreviewRequest() {
    const snapshot = this.frozenInvoiceProfile();
    const unchangedFrozen = !!snapshot && snapshot.profile_id === this.invoiceProfileId() && !this.invoiceProfileExplicitlyChanged();
    const raw = this.form.getRawValue();
    return {
      ...(this.quotation()?.id ? { quotation_id: this.quotation()!.id } : {}),
      ...(!unchangedFrozen && this.invoiceProfileId() != null ? { invoice_profile_id: this.invoiceProfileId()! } : {}),
      contract_object: raw.contract_object,
      due_date: raw.due_date || (this.quotation()?.destination === 'contract' ? null : undefined),
      ...(this.aiuInputRequired() ? { aiu_value: Number(raw.aiu_value) } : {}),
      items: raw.items.map((item: any) => ({
        product_id: item.product_id || undefined,
        product_variant_id: item.product_variant_id || undefined,
        product_name: item.product_name,
        variant_sku: item.variant_sku || undefined,
        quantity: Number(item.quantity),
        unit_price: Number(item.unit_price),
        discount_amount: Number(item.discount_amount || 0),
        total_price: Number(item.total_price || 0),
      })),
    };
  }

  requestContractPreview(): void {
    if (!this.isContractMode()) return;
    this.contractPreview.set(null);
    this.previewError.set(null);
    this.previewPending.set(this.canPreviewContract());
    // Always emit: switchMap cancels an in-flight request even if the new form
    // state is invalid, so a late old response can never re-enable save.
    this.contractPreview$.next();
  }

  // ── Customer Search ──

  onCustomerSearchInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.customerSearchTerm.set(value);
    this.customerSearch$.next(value);
  }

  selectCustomer(customer: any, preferredLocationId: number | null = null): void {
    this.selectedCustomer.set(customer);
    this.customerRequiredError.set(false);
    this.customerSearchTerm.set('');
    this.customerResults.set([]);
    this.loadCustomerLocations(customer?.id, preferredLocationId);
  }

  /** Línea del buscador: con establecimiento, la ubicación llega preseleccionada. */
  selectCustomerRow(row: CustomerEstablishmentRow<CustomerWithEstablishmentsLike>): void {
    this.selectCustomer(row.customer, row.establishment?.id ?? null);
  }

  establishmentText(establishment: EstablishmentLike | null): string {
    return establishmentSummary(establishment);
  }

  removeCustomer(): void {
    if (this.customerLocked()) return;
    this.selectedCustomer.set(null);
    this.customerLocations.set([]);
    this.selectedLocationId.set(null);
  }

  /**
   * Loads the customer's locations; preselects the saved one, or the primary
   * only when choosing a customer. Editing a quotation saved without a
   * location keeps it without one until the user picks it.
   */
  private loadCustomerLocations(
    customerId: number | undefined,
    preferredId: number | null,
    preselectPrimary = true,
  ): void {
    this.customerLocations.set([]);
    this.selectedLocationId.set(null);
    if (!customerId) return;
    this.customerLocationsService
      .listByCustomer(customerId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((locations) => {
        if (this.selectedCustomer()?.id !== customerId) return;
        this.customerLocations.set(locations);
        const saved = locations.find((l) => l.id === preferredId);
        const chosen = preselectPrimary
          ? saved ?? locations.find((l) => l.is_primary) ?? locations[0]
          : saved;
        this.selectedLocationId.set(chosen?.id ?? null);
      });
  }

  /**
   * B.2/F-003 (FB-05): al elegir perfil, precarga condiciones y notas desde
   * el detalle con la version congelada — solo los vacios, para no pisar lo
   * ya digitado. El catalogo liviano no trae los textos, asi que se piden
   * aqui; si falla, el formulario sigue desde cero. El backend repite la
   * precarga al crear (fuente final), por eso `profile_id` viaja en el DTO.
   */
  onProfileSelect(event: Event): void {
    const raw = (event.target as HTMLSelectElement).value;
    const requestId = ++this.profileRequestId;
    if (!raw) {
      this.selectedProfile.set(null);
      this.selectedProfileDetail.set(null);
      return;
    }
    const profile = this.quotationProfiles().find((p) => String(p.id) === raw) || null;
    this.selectedProfile.set(profile);
    this.selectedProfileDetail.set(null);
    if (!profile || profile.id == null) return;
    this.profilesService
      .getProfile(Number(profile.id))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (detail) => {
          if (requestId !== this.profileRequestId || this.selectedProfile()?.id !== profile.id) return;
          this.selectedProfileDetail.set(detail);
          if (this.isEditMode()) return;
          const config: QuotationProfileConfig = detail.current_config ?? {};
          const patch: Record<string, string> = {};
          const notesControl = this.form.get('notes');
          const termsControl = this.form.get('terms_and_conditions');
          const validUntilControl = this.form.get('valid_until');
          if (config.notes && notesControl?.pristine && !notesControl.value) {
            patch['notes'] = config.notes;
          }
          if (config.payment_terms && termsControl?.pristine && !termsControl.value) {
            patch['terms_and_conditions'] = config.payment_terms;
          }
          if (config.validity_days !== undefined && validUntilControl?.pristine && !validUntilControl.value) {
            const validUntil = new Date();
            validUntil.setDate(validUntil.getDate() + config.validity_days);
            patch['valid_until'] = toLocalDateString(validUntil);
          }
          if (Object.keys(patch).length > 0) {
            this.form.patchValue(patch);
          }
        },
        error: () => {},
      });
  }

  // ── Product Search ──

  onProductSearchInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.productSearchTerm.set(value);
    this.productSearch$.next(value);
  }

  addProduct(product: any): void {
    if (product.has_variants && product.product_variants?.length > 0) {
      this.pendingVariantProduct.set(product);
      this.selectedVariantId.set(null);
      this.productSearchTerm.set('');
      this.productResults.set([]);
      return;
    }
    this.addProductWithVariant(product, null);
  }

  addProductWithVariant(product: any, variant: any): void {
    // QUI-1090 (r3 P1-A): un servicio `per_hour` guarda la tarifa por hora; la
    // línea se cotiza a tarifa × horas, igual que el POS y el backend.
    const basePrice = this.isContractMode()
      ? 0
      : applyServicePriceFactor(
          Number(variant?.price_override ?? product.price ?? 0),
          product,
          variant,
        );
    const taxEntries = taxEntriesFromAssignments(product.tax_assignments);
    const taxRate = taxEntries.reduce((sum, entry) => sum + entry.rate, 0);

    const productId = Number(product.id);
    if (Number.isFinite(productId)) {
      this.itemProductCache.set(productId, product);
      // Pre-fetch overrides only if the product actually supports multi-tarifa.
      if (product.has_multiple_price_tiers === true && this.canApplyPricingTier()) {
        this.ensureProductOverridesLoaded(productId);
      }
    }

    this.itemsArray.push(this.createItemGroup({
      product_id: productId,
      product_variant_id: variant?.id,
      product_name: product.name,
      variant_sku: variant?.sku || product.sku,
      quantity: 1,
      unit_price: basePrice,
      tax_rate: taxRate,
      tax_amount_item: 0,
      total_price: 0,
      has_multiple_price_tiers: product.has_multiple_price_tiers === true,
      enabled_price_tier_ids: product.enabled_price_tier_ids ?? [],
      // Sin tarifa aplicada al agregar: el packSize se resuelve en onTierChange.
      units_per_package: null,
      price_unit_quantity: Number(product.price_unit_quantity ?? 1) || 1,
      base_price: Number(product.price ?? basePrice),
      tax_entries: taxEntries,
    }));

    // El total y el impuesto de la línea los deriva `recalculateItem`, que es
    // el único lugar que conoce la escala y la base gravable.
    this.recalculateItem(this.itemsArray.length - 1);

    this.pendingVariantProduct.set(null);
    this.selectedVariantId.set(null);
    this.productSearchTerm.set('');
    this.productResults.set([]);
  }

  selectVariant(variant: any): void {
    const product = this.pendingVariantProduct();
    if (!product) return;
    this.addProductWithVariant(product, variant);
  }

  /**
   * B.3 — linea personalizada sin producto (como POS/factura). Nombre,
   * precio e impuesto los digita el usuario en la fila; `recalculateItem`
   * es matematica pura y no exige producto. El DTO ya omite `product_id`
   * ausente y el backend lo acepta (columna nullable).
   */
  addCustomLine(): void {
    this.itemsArray.push(this.createItemGroup({
      product_name: '',
      quantity: 1,
      unit_price: 0,
      tax_rate: 0,
      tax_amount_item: 0,
      total_price: 0,
      price_unit_quantity: 1,
    }));
    this.recalculateItem(this.itemsArray.length - 1);
    this.productSearchTerm.set('');
    this.productResults.set([]);
  }

  /** La fila es personalizada cuando no trae producto del catalogo. */
  isCustomLine(itemGroup: any): boolean {
    const pid = itemGroup.get('product_id')?.value;
    return pid === undefined || pid === null || pid === '';
  }

  /** Impuesto en % (0-100) para la fila personalizada; guarda fraccion 0-1. */
  customTaxPercent(itemGroup: any): number {
    return Number(itemGroup.get('tax_rate')?.value || 0) * 100;
  }

  onCustomTaxChange(index: number, event: Event): void {
    const group = this.itemsArray.at(index) as FormGroup;
    if (!group) return;
    const pct = Number((event.target as HTMLInputElement).value || 0);
    group.patchValue({ tax_rate: Math.min(Math.max(pct, 0), 100) / 100 });
    this.recalculateItem(index);
  }

  cancelVariantSelection(): void {
    this.pendingVariantProduct.set(null);
    this.selectedVariantId.set(null);
  }

  getVariantLabel(variant: any): string {
    return variant.attributes?.map((a: any) => a.attribute_value).join(' / ') || variant.sku || 'Variante';
  }

  // ── Items Management ──

  removeItem(index: number): void {
    this.itemsArray.removeAt(index);
    this.recalculateGrandTotal();
    this.requestContractPreview();
  }

  /**
   * Escala de precio efectiva de la línea.
   *
   * `price_unit_quantity` es la *price unit*: con 1000, `unit_price` es el
   * precio de 1.000 unidades de stock ("$5.000 el metro" sobre milímetros).
   * Una PRESENTACIÓN manda sobre ella: ahí `unit_price` ya es el precio del
   * paquete y `quantity` cuenta paquetes, así que no se divide otra vez.
   */
  private effectivePriceUnit(group: FormGroup): number {
    const packSize = Number(group.get('units_per_package')?.value ?? 0);
    if (packSize > 1) return 1;
    const scale = Number(group.get('price_unit_quantity')?.value ?? 1);
    return Number.isFinite(scale) && scale > 1 ? scale : 1;
  }

  /** Tasas de la línea: las del producto, o la digitada en una línea libre. */
  private lineTaxEntries(group: FormGroup): QuotationLineTaxEntry[] {
    if (this.isCustomLine(group)) {
      const rate = Number(group.get('tax_rate')?.value || 0);
      // Línea libre: la tasa digitada se suma sobre el precio (sin tipo fiscal).
      return rate > 0 ? [{ rate, inclusive: false, type: null }] : [];
    }
    return (group.get('tax_entries')?.value as QuotationLineTaxEntry[] | null) ?? [];
  }

  /** Rótulo por tipo real: «IVA 19% incl.», «INC 8% incl.», «IVA 19% + IBUA 5%». */
  taxLabel(itemGroup: any): string {
    return this.lineTaxEntries(itemGroup as FormGroup)
      .map((entry) => {
        const pct = Math.round(entry.rate * 10000) / 100;
        const type = (entry.type || 'iva').toUpperCase();
        return `${type} ${pct}%${entry.inclusive ? ' incl.' : ''}`;
      })
      .join(' + ');
  }

  /**
   * ESTIMADO de la línea (P1-1). El backend recalcula el impuesto al guardar
   * con las tasas del producto; esto sólo anticipa el signo con la misma regla:
   * lo incluido se despeja del precio (no crece el total) y lo agregado se
   * suma sobre la base neta. Puede diferir en centavos del truncado DIAN.
   */
  recalculateItem(index: number): void {
    const group = this.itemsArray.at(index) as FormGroup;
    const qty = Number(group.get('quantity')?.value || 0);
    const price = Number(group.get('unit_price')?.value || 0);
    const discount = Number(group.get('discount_amount')?.value || 0);
    const entries = this.isContractMode() ? [] : this.lineTaxEntries(group);
    const inclusiveRate = entries
      .filter((entry) => entry.inclusive)
      .reduce((sum, entry) => sum + entry.rate, 0);
    const totalRate = entries.reduce((sum, entry) => sum + entry.rate, 0);

    // `total_price` es la base NETA de la línea antes del descuento: el
    // backend resta el descuento una sola vez en la cabecera
    // (`subtotal - descuentos + impuestos`).
    const lineUnits = qty / this.effectivePriceUnit(group);
    const totalPrice = this.isContractMode() ? Math.max(price * qty, 0) : estimateNetBase(price, inclusiveRate) * lineUnits;
    // La base gravable va después del descuento, no sobre el bruto.
    const taxAmountItem = Math.max(totalPrice - discount, 0) * totalRate;

    group.patchValue({
      tax_rate: this.isContractMode() ? 0 : totalRate,
      total_price: totalPrice,
      tax_amount_item: taxAmountItem,
      line_final_total: Math.max(totalPrice - discount, 0) + taxAmountItem,
    });
    this.recalculateGrandTotal();
  }

  private recalculateGrandTotal(): void {
    let subtotal = 0;
    let discount = 0;
    let tax = 0;
    for (let i = 0; i < this.itemsArray.length; i++) {
      const group = this.itemsArray.at(i);
      subtotal += Number(group.get('total_price')?.value || 0);
      discount += Number(group.get('discount_amount')?.value || 0);
      tax += Number(group.get('tax_amount_item')?.value || 0);
    }
    this.subtotalAmount.set(subtotal);
    this.discountAmount.set(discount);
    this.taxAmount.set(tax);
    // Misma fórmula que la cabecera del backend, para que lo que se ve acá sea
    // exactamente lo que queda guardado.
    this.grandTotal.set(subtotal - discount + tax);
  }

  // ── Save ──

  onSave(): void {
    if (this.itemsArray.length === 0 || this.isSaving()) return;
    if (this.itemsArray.invalid) {
      this.itemsArray.markAllAsTouched();
      return;
    }
    if (this.form.getRawValue().destination === 'contract' && !this.selectedCustomer()) {
      this.customerRequiredError.set(true);
      return;
    }
    this.customerRequiredError.set(false);
    if (this.isContractMode() && (!this.contractPreview() || this.previewPending() || this.previewError() || !this.canPreviewContract())) return;
    this.submitPending.set(true);

    const formValue = this.form.value;
    // B.2: el <select> nativo entrega string; '' = sin perfil (se omite, FB-05).
    // getRawValue() porque en edicion los controles van deshabilitados (ADR-01).
    const rawValue = this.form.getRawValue();
    const profileId = rawValue.profile_id ? Number(rawValue.profile_id) : undefined;
    const isContract = rawValue.destination === 'contract';
    const economicChanged = isContract && this.contractEconomicsChanged(rawValue);
    const dto: QuotationFormSaveDto = {
      customer_id: this.selectedCustomer()?.id,
      ...(this.selectedLocationId() != null ? { customer_address_id: this.selectedLocationId()! } : {}),
      // B.2: destino solo al crear; en edicion se omite (inmutable, ADR-01).
      // Sin valor explicito el backend aplica `sale` (A.1).
      ...(!this.quotation() && rawValue.destination ? { destination: rawValue.destination } : {}),
      ...(profileId != null && Number.isFinite(profileId) ? { profile_id: profileId } : {}),
      valid_until: formValue.valid_until || undefined,
      notes: formValue.notes || undefined,
      internal_notes: formValue.internal_notes || undefined,
      terms_and_conditions: formValue.terms_and_conditions || undefined,
      ...(isContract && (economicChanged || !this.quotation()) ? {
        ...(this.invoiceProfileId() != null && (!this.quotation() || this.invoiceProfileExplicitlyChanged())
          ? { invoice_profile_id: this.invoiceProfileId()! } : {}),
        contract_object: rawValue.contract_object || '',
        due_date: rawValue.due_date || (this.quotation()?.destination === 'contract' ? null : undefined),
        ...(this.aiuInputRequired() ? { aiu_value: Number(rawValue.aiu_value) } : {}),
      } : {}),
      ...((!isContract || economicChanged || !this.quotation()) ? { items: formValue.items.map((item: any) => isContract ? ({
        product_id: item.product_id || undefined,
        product_variant_id: item.product_variant_id || undefined,
        product_name: item.product_name,
        variant_sku: item.variant_sku || undefined,
        quantity: item.quantity,
        unit_price: item.unit_price,
        discount_amount: item.discount_amount || 0,
        total_price: item.total_price,
      }) : ({
        product_id: item.product_id || undefined,
        product_variant_id: item.product_variant_id || undefined,
        product_name: item.product_name,
        variant_sku: item.variant_sku || undefined,
        quantity: item.quantity,
        unit_price: item.unit_price,
        discount_amount: item.discount_amount || 0,
        tax_rate: item.tax_rate || 0,
        tax_amount_item: item.tax_amount_item || 0,
        total_price: item.total_price,
        // Multi-tarifa: send tier id only when set (backend validates permission).
        applied_price_tier_id:
          item.applied_price_tier_id != null
            ? Number(item.applied_price_tier_id)
            : undefined,
      })) } : {}),
    };

    this.save.emit(dto);
    // Keep a same-tick latch for rapid duplicate clicks. The parent input is
    // authoritative while the request is in flight; a microtask also releases
    // this latch if the parent receives a synchronous error before input change
    // detection has observed `saving=true`.
    queueMicrotask(() => this.submitPending.set(false));
  }

  private contractEconomicsChanged(rawValue: any): boolean {
    const quotation = this.quotation();
    const snapshot = quotation?.contract_economic_snapshot;
    if (!quotation || !snapshot || this.invoiceProfileExplicitlyChanged()) return true;
    if ((rawValue.contract_object || '') !== snapshot.contract_object ||
        (rawValue.due_date || null) !== (snapshot.due_date || null)) return true;
    if (this.aiuInputRequired() && Number(rawValue.aiu_value) !== Number(snapshot.aiu_value)) return true;
    const existing = quotation.quotation_items ?? [];
    const current = rawValue.items ?? [];
    if (existing.length !== current.length) return true;
    return current.some((item: any, index: number) => {
      const original = existing[index];
      return !original || item.product_name !== original.product_name ||
        Number(item.quantity) !== Number(original.quantity) ||
        Number(item.unit_price) !== Number(original.unit_price) ||
        Number(item.discount_amount || 0) !== Number(original.discount_amount || 0) ||
        (item.product_id || null) !== (original.product_id || null) ||
        (item.product_variant_id || null) !== (original.product_variant_id || null);
    });
  }

  onClose(): void {
    if (this.isSaving()) return;
    this.close.emit();
  }

  // ── Private Helpers ──

  private createItemGroup(item: {
    product_id?: number;
    product_variant_id?: number;
    product_name: string;
    variant_sku?: string;
    quantity: number;
    unit_price: number;
    discount_amount?: number;
    tax_rate?: number;
    tax_amount_item?: number;
    total_price: number;
    applied_price_tier_id?: number | null;
    applied_price_tier_name?: string | null;
    has_multiple_price_tiers?: boolean;
    enabled_price_tier_ids?: number[];
    units_per_package?: number | null;
    /** *Price unit* del producto: 1000 = `unit_price` cotiza 1.000 unidades. */
    price_unit_quantity?: number | null;
    base_price?: number;
    tax_entries?: QuotationLineTaxEntry[];
  }): FormGroup {
    return this.fb.group({
      product_id: [item.product_id],
      product_variant_id: [item.product_variant_id],
      product_name: [item.product_name, Validators.required],
      variant_sku: [item.variant_sku],
      quantity: [item.quantity, [Validators.required, Validators.min(1)]],
      unit_price: [item.unit_price, [Validators.required, Validators.min(0)]],
      discount_amount: [item.discount_amount || 0],
      tax_rate: [item.tax_rate || 0],
      tax_amount_item: [item.tax_amount_item || 0],
      total_price: [item.total_price],
      // Multi-tarifa (Phase 5)
      applied_price_tier_id: [item.applied_price_tier_id ?? null],
      applied_price_tier_name: [item.applied_price_tier_name ?? null],
      has_multiple_price_tiers: [item.has_multiple_price_tiers ?? false],
      enabled_price_tier_ids: [item.enabled_price_tier_ids ?? []],
      units_per_package: [item.units_per_package ?? null],
      price_unit_quantity: [item.price_unit_quantity ?? 1],
      base_price: [item.base_price ?? item.unit_price],
      // Estimado del modal (P1-1): no viajan al backend.
      tax_entries: [item.tax_entries ?? []],
      line_final_total: [0],
    });
  }

  // ── Multi-tarifa (Phase 5) ──

  /** Template helper: narrow `AbstractControl` to `FormGroup`. */
  asFormGroup(control: any): FormGroup {
    return control as FormGroup;
  }

  /** Whether the row should expose a tier selector. */
  canShowTierSelector(itemGroup: FormGroup): boolean {
    return (
      !!itemGroup.get('has_multiple_price_tiers')?.value &&
      this.canApplyPricingTier() &&
      this.visibleTiersForItem(itemGroup).length > 0
    );
  }

  visibleTiersForItem(itemGroup: FormGroup): PriceTier[] {
    const enabledIds = itemGroup.get('enabled_price_tier_ids')?.value ?? [];
    if (!Array.isArray(enabledIds) || enabledIds.length === 0) return [];
    const enabled = new Set(enabledIds.map(Number));
    return this.availableTiers().filter((tier) => enabled.has(tier.id));
  }

  getItemTierId(itemGroup: FormGroup): number | null {
    const v = itemGroup.get('applied_price_tier_id')?.value;
    return v == null ? null : Number(v);
  }

  getItemUnitsPerPackage(itemGroup: FormGroup): number | null {
    const v = itemGroup.get('units_per_package')?.value;
    return v == null ? null : Number(v);
  }

  /**
   * Apply (or clear) a tier on a quotation item: re-resolves unit_price via
   * PriceResolverService and persists the choice in the form group so it is
   * sent to the backend on save.
   */
  onTierChange(index: number, tierId: number | null): void {
    if (!this.canApplyPricingTier()) return;
    const group = this.itemsArray.at(index) as FormGroup;
    if (!group) return;

    const tier = tierId == null
      ? null
      : this.visibleTiersForItem(group).find((t) => t.id === tierId) || null;
    if (tierId != null && !tier) return;

    const productId = Number(group.get('product_id')?.value);
    const product = Number.isFinite(productId)
      ? this.itemProductCache.get(productId)
      : undefined;
    const basePrice = Number(group.get('base_price')?.value || 0);
    const taxRate = Number(group.get('tax_rate')?.value || 0);

    const overridesAll = Number.isFinite(productId)
      ? this.productOverrides()[productId] ?? []
      : [];
    const overrides = (tier
      ? overridesAll.filter((o) => o.price_tier_id === tier.id)
      : []
    ).map((o) => ({
      variant_id: o.variant_id ?? null,
      override_price: o.override_price == null ? null : Number(o.override_price),
      override_units_per_package: o.override_units_per_package ?? null,
    }));

    // QUI-1090 (r3 P1-A): campos de servicio para que la tarifa se aplique sobre
    // tarifa × horas de un servicio `per_hour` (la variante con duración propia gana).
    const variantId = Number(group.get('product_variant_id')?.value);
    const serviceVariant = Number.isFinite(variantId)
      ? (product?.product_variants ?? []).find((v) => Number(v.id) === variantId)
      : undefined;
    const resolution = this.priceResolver.resolveWithTier(
      {
        id: String(productId),
        base_price: basePrice,
        is_on_sale: product?.is_on_sale ?? false,
        sale_price: product?.sale_price ?? null,
        track_inventory: product?.track_inventory ?? true,
        has_multiple_price_tiers: !!group.get('has_multiple_price_tiers')?.value,
        product_type: product?.product_type ?? null,
        service_pricing_type: product?.service_pricing_type ?? null,
        service_duration_minutes: product?.service_duration_minutes ?? null,
      },
      serviceVariant
        ? {
            id: String(serviceVariant.id),
            price_override: null,
            is_on_sale: false,
            sale_price: null,
            track_inventory_override: null,
            service_pricing_type: serviceVariant.service_pricing_type ?? null,
            service_duration_minutes: serviceVariant.service_duration_minutes ?? null,
          }
        : undefined,
      tier
        ? {
            id: tier.id,
            name: tier.name,
            discount_percentage: tier.discount_percentage ?? 0,
            adjustment_type: tier.adjustment_type ?? null,
            adjustment_value: tier.adjustment_value ?? null,
            amount_scope: tier.amount_scope ?? null,
            is_package_unit: !!tier.is_package_unit,
            units_per_package: tier.units_per_package ?? null,
          }
        : null,
      overrides,
      taxRate,
    );

    const unitPrice = Number(resolution.unitPrice.toFixed(2));
    group.patchValue({
      unit_price: unitPrice,
      applied_price_tier_id: resolution.appliedPriceTierId ?? null,
      applied_price_tier_name: resolution.appliedPriceTierName ?? null,
      units_per_package: resolution.unitsPerPackage ?? null,
    });
    this.recalculateItem(index);
  }

  /** Pre-fetch overrides for the product so the selector resolves instantly. */
  private ensureProductOverridesLoaded(productId: number): void {
    if (!Number.isFinite(productId) || productId <= 0) return;
    if (this.productOverrides()[productId]) return;
    this.priceTierCache
      .getProductOverrides(productId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (overrides) =>
          this.productOverrides.update((current) => ({
            ...current,
            [productId]: overrides || [],
          })),
        error: () =>
          this.productOverrides.update((current) => ({
            ...current,
            [productId]: [],
          })),
      });
  }
}
