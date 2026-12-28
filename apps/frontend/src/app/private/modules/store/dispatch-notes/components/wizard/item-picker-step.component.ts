import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  FormControl,
  FormGroup,
  FormsModule,
  ReactiveFormsModule,
} from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { Observable, Subscription, firstValueFrom, forkJoin, from, of } from 'rxjs';
import { catchError, finalize, map, mergeMap, reduce, switchMap, takeWhile } from 'rxjs/operators';
// Solo tipos: el runtime de xlsx (7,2 MB) entra por `await import` dentro del
// handler, que es el unico camino que lo necesita.
import type * as XLSX from 'xlsx';

import {
  AiReviewAckComponent,
  AlertBannerComponent,
  ButtonComponent,
  EmptyStateComponent,
  IconComponent,
  InputComponent,
  InputsearchComponent,
  SelectorComponent,
  TextareaComponent,
  ToastService,
} from '../../../../../../shared/components';
import type { SelectorOption } from '../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { toLocalDateString } from '../../../../../../shared/utils/date.util';
import { PosProductService, Product } from '../../../pos/services/pos-product.service';
import { LocationsService } from '../../../inventory/services/locations.service';
import type {
  ApiResponse,
  InventoryLocation,
} from '../../../inventory/interfaces';
import { ReceiptScanItem, ReceiptScanResult } from '../../interfaces/dispatch-note.interface';
import { injectAiJobProgress } from '../../../../../../shared/utils/ai-job-progress';
import { AiJobProgressComponent } from '../../../../../../shared/components/ai-job-progress/ai-job-progress.component';
import { DispatchNotesService } from '../../services/dispatch-notes.service';
import { BulkUploadLogService } from '../../../bulk-uploads/services/bulk-upload-log.service';
import {
  DispatchNoteWizardService,
  WizardItem,
} from '../../services/dispatch-note-wizard.service';
import { WizardStepSectionComponent } from './wizard-step-section.component';
import {
  DOCUMENT_LINES_COPY,
  DocumentLinesApi,
  DocumentLinesNotice,
  ImportDocumentLine,
  ImportDocumentLineUnmatched,
  ImportDocumentLinesHandoff,
  clearDocumentLinesHandoff,
  documentLineDismissal,
  documentLineKey,
  documentLineLabel,
  documentLineName,
  documentLinesErrorMessage,
  documentLinesHandOffWarning,
  documentLinesNotice,
  documentLinesNotices,
  documentLinesRefused,
  mergeDocumentLines,
  mixedCostUnits,
  pendingMixedUnits,
  readDocumentLinesHandoff,
  roundMoney,
  sumQuantities,
} from '../../../settings/imports/services/document-lines.api';
import { AppImageDirective } from '../../../../../../shared/directives/app-image.directive';

/** Item capture mode for the picker step. */
type ImportMode = 'manual' | 'excel' | 'ai';

/**
 * Internal normalized suggestion shared by both the IA and Excel paths. Excel
 * rows produce `matched_product_id = null`; IA rows carry the backend match.
 */
interface ReceiptSuggestion {
  product_name: string;
  sku: string | null;
  quantity: number;
  unit_price: number | null;
  matched_product_id: number | null;
  matched_variant_id: number | null;
  confidence: 'high' | 'low' | 'none';
}

/** Catalog searches in flight while the lines of an import load (u5-20). */
const IMPORT_PRICE_LOOKUPS = 6;

/**
 * Products with cost asked for their serial mark and image (u5-28): the API
 * takes 300 requests a minute per connection, shared with the rest of the panel.
 */
const IMPORT_MARK_LOOKUPS = 150;

/** Products of the import whose «S/N» mark nobody could read. */
export const serialsUnknown = (count: number): string =>
  `No pudimos consultar en el catálogo si ${count === 1 ? '1 producto de la importación lleva' : `${count} productos de la importación llevan`} serial: revísa${count === 1 ? 'lo' : 'los'} antes de confirmar la remisión.`;

/** The same notice in a note that goes out: what its items carry is a price or a value, not a cost. */
function inTermsOfValue(notice: DocumentLinesNotice): DocumentLinesNotice {
  if (notice.kind === 'unpriced') {
    return { ...notice, title: notice.title.replace(/sin costo$/, 'sin precio'), hint: notice.hint.replace('no trae su costo', 'no trae su precio') };
  }
  if (notice.kind !== 'mixed') return notice;
  const reword = (text: string): string => text.replace(/sin costo/g, 'sin valor').replace(/El costo/g, 'El valor');
  return { ...notice, title: reword(notice.title), hint: reword(notice.hint), labels: notice.labels.map((label) => label.replace(/sin costo$/, 'sin valor')) };
}

/** A suggested line that still needs a catalog product to be linked. */
interface PendingLink {
  id: string;
  product_name: string;
  sku: string | null;
  quantity: number;
  unit_price: number | null;
  confidence: 'high' | 'low' | 'none';
}

/**
 * Fused "Ítems y bodega" step for the free-picker subtypes (transfer / return /
 * purchase_receipt) — step index 2.
 *
 * Absorbe la lógica de `details-step` (bodega de origen + fecha + notas) dentro
 * del picker de ítems para que, en un solo paso, se elijan los productos y la
 * bodega desde donde salen. `canProceed` (case 2) exige ítems válidos **y**
 * `dispatch_location_id`.
 *
 * Tres modos de captura de ítems:
 *  - **Manual** (always): free product search + add.
 *  - **Excel** (only `purchase_receipt`): client-side `.xlsx/.xls/.csv` parse
 *    with SheetJS; exact-SKU auto-match, the rest go to "por vincular".
 *  - **IA** (only `purchase_receipt`): upload a photo/PDF of the receipt →
 *    backend scan; backend-matched lines are added directly, the rest go to
 *    "por vincular".
 *
 * IA/Excel produce product NAMES; `purchase_receipt` requires `product_id`, so
 * unmatched lines must be resolved to a catalog product (per-row search) before
 * they become `WizardItem`s. Uses `PosProductService.searchProducts` for both
 * the manual search and the per-row resolution.
 *
 * Zoneless puro: signal/computed, sin NgZone/markForCheck.
 */
@Component({
  selector: 'app-dispatch-wizard-item-picker-step',
  standalone: true,
  imports: [
    AppImageDirective,
    EmptyStateComponent,
    IconComponent,
    InputComponent,
    InputsearchComponent,
    SelectorComponent,
    TextareaComponent,
    CurrencyPipe,
    FormsModule,
    ReactiveFormsModule,
    WizardStepSectionComponent,
    AiReviewAckComponent,
    AiJobProgressComponent,
    AlertBannerComponent,
    ButtonComponent,
  ],
  template: `
    <div class="space-y-4">
      <!-- ═══ ÍTEMS ═══ -->
      <app-wizard-step-section
        icon="package"
        title="Ítems y bodega"
        subtitle="Agrega los productos a despachar y elige la bodega de origen"
        [dense]="true"
      >
        <!-- Mode selector — Excel/IA only for purchase_receipt (ref R4c) -->
        @if (importEnabled()) {
          <div
            class="flex gap-1 p-1 rounded-lg bg-[var(--color-surface-elevated)] border border-[var(--color-border)]"
          >
            <button
              type="button"
              class="flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded-md text-xs font-semibold
                     transition-colors min-h-[36px]"
              [class]="modeButtonClass('manual')"
              (click)="setMode('manual')"
            >
              <app-icon name="search" [size]="14"></app-icon>
              Manual
            </button>
            <button
              type="button"
              class="flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded-md text-xs font-semibold
                     transition-colors min-h-[36px]"
              [class]="modeButtonClass('excel')"
              (click)="setMode('excel')"
            >
              <app-icon name="file-spreadsheet" [size]="14"></app-icon>
              Excel
            </button>
            <button
              type="button"
              class="flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded-md text-xs font-semibold
                     transition-colors min-h-[36px]"
              [class]="modeButtonClass('ai')"
              (click)="setMode('ai')"
            >
              <app-icon name="sparkles" [size]="14"></app-icon>
              IA
            </button>
          </div>
        }

        <!-- ═══ MANUAL ═══ -->
        @if (effectiveMode() === 'manual') {
          <app-inputsearch
            placeholder="Buscar por nombre, SKU o código de barras..."
            [debounceTime]="300"
            (search)="onSearch($event)"
          ></app-inputsearch>

          @if (searchResults().length > 0) {
            <div
              class="border border-[var(--color-border)] rounded-lg max-h-44 overflow-y-auto bg-[var(--color-surface)]"
            >
              @for (product of searchResults(); track product.id) {
                <button
                  type="button"
                  class="w-full text-left p-2 flex items-center gap-2
                         hover:bg-[var(--color-primary-light)] transition-colors duration-200
                         border-b border-[var(--color-border)] last:border-b-0
                         min-h-[44px]"
                  (click)="addProduct(product)"
                >
                  <div
                    class="w-8 h-8 rounded-md bg-[var(--color-surface-elevated)] flex items-center justify-center shrink-0 overflow-hidden"
                  >
                    @if (product.image_url || product.image) {
                      <img
                        [appImage]="product.image_url || product.image"
                        display="112px"
                        [alt]="product.name"
                        class="w-full h-full object-cover"
                      />
                    } @else {
                      <app-icon name="package" [size]="14" color="var(--color-text-muted)"></app-icon>
                    }
                  </div>
                  <div class="flex-1 min-w-0">
                    <p class="font-medium text-sm text-[var(--color-text-primary)] truncate">
                      {{ product.name }}
                    </p>
                    @if (product.sku) {
                      <p class="text-xs text-[var(--color-text-muted)] truncate">
                        SKU: {{ product.sku }}
                      </p>
                    }
                  </div>
                  <span class="text-sm font-semibold text-[var(--color-text-primary)] shrink-0">
                    {{ product.final_price || product.price | currency }}
                  </span>
                  <app-icon name="plus" [size]="14" color="var(--color-primary)" class="shrink-0"></app-icon>
                </button>
              }
            </div>
          }

          @if (loading()) {
            <div class="flex items-center gap-2 py-2">
              <div
                class="w-4 h-4 border-2 border-[var(--color-primary)] border-t-transparent rounded-full animate-spin shrink-0"
              ></div>
              <span class="text-sm text-[var(--color-text-secondary)]">Buscando...</span>
            </div>
          }
        }

        <!-- ═══ EXCEL ═══ -->
        @if (effectiveMode() === 'excel') {
          <input
            #excelInput
            type="file"
            accept=".xlsx,.xls,.csv"
            class="hidden"
            (change)="onExcelSelected($event, excelInput)"
          />
          <button
            type="button"
            class="w-full border-2 border-dashed border-[var(--color-border)] rounded-lg p-5 text-center
                   hover:border-[var(--color-primary)] transition-colors"
            [disabled]="parsing()"
            (click)="excelInput.click()"
          >
            @if (parsing()) {
              <div class="flex flex-col items-center gap-2">
                <div
                  class="w-6 h-6 border-2 border-[var(--color-primary)] border-t-transparent rounded-full animate-spin"
                ></div>
                <span class="text-sm text-[var(--color-text-secondary)]">Procesando archivo...</span>
              </div>
            } @else {
              <app-icon name="file-spreadsheet" [size]="28" color="var(--color-primary)" class="mx-auto"></app-icon>
              <p class="mt-2 text-sm font-medium text-[var(--color-text-primary)]">
                Sube un archivo Excel (.xlsx, .xls, .csv)
              </p>
              <p class="text-xs text-[var(--color-text-muted)] mt-0.5">Haz clic para seleccionar</p>
            }
          </button>
          <div
            class="rounded-lg p-2.5 text-xs leading-relaxed"
            style="background: color-mix(in srgb, var(--color-primary) 5%, var(--color-surface));"
          >
            <p class="font-semibold text-[var(--color-text-secondary)] mb-0.5">Columnas soportadas</p>
            <p class="text-[var(--color-text-muted)]">
              <b>Nombre</b> (nombre / producto / descripción),
              <b>SKU</b> (sku / código / referencia),
              <b>Cantidad</b> (cantidad / qty / unidades),
              <b>Precio</b> (precio / valor / costo).
              La primera fila debe ser el encabezado. Los SKU exactos se vinculan
              automáticamente; el resto queda "por vincular".
            </p>
          </div>
        }

        <!-- ═══ IA ═══ -->
        @if (effectiveMode() === 'ai') {
          <input
            #aiInput
            type="file"
            accept="image/*,application/pdf,.pdf"
            class="hidden"
            (change)="onAiSelected($event, aiInput)"
          />
          @if (aiProgress.visible()) {
            <div class="w-full rounded-lg border border-[var(--color-border)] p-4 space-y-3">
              <app-ai-job-progress
                [progress]="aiProgress"
                [showRetry]="!!lastAiFile()"
                (retry)="retryAiScan()"
              />
              @if (aiProgress.running()) {
                <p class="text-xs text-[var(--color-text-muted)]">
                  Escaneando el recibo con IA. Si recargas la página, retomamos el estado real.
                </p>
              } @else {
                <button
                  type="button"
                  class="text-xs font-medium text-[var(--color-primary)] hover:underline"
                  (click)="aiInput.click()"
                >
                  Elegir otro archivo
                </button>
              }
            </div>
          } @else {
            <button
              type="button"
              class="w-full border-2 border-dashed border-[var(--color-border)] rounded-lg p-5 text-center
                     hover:border-[var(--color-primary)] transition-colors"
              (click)="aiInput.click()"
            >
              <app-icon name="sparkles" [size]="28" color="var(--color-primary)" class="mx-auto"></app-icon>
              <p class="mt-2 text-sm font-medium text-[var(--color-text-primary)]">
                Sube una foto o PDF del recibo
              </p>
              <p class="text-xs text-[var(--color-text-muted)] mt-0.5">
                La IA detectará los productos y cantidades
              </p>
            </button>
          }
        }

        <!-- Import feedback (detected supplier / warnings) -->
        @if (detectedSupplierName() && effectiveMode() !== 'manual') {
          <div
            class="flex items-center gap-2 rounded-lg p-2 text-xs"
            style="background: color-mix(in srgb, var(--color-success) 8%, var(--color-surface));"
          >
            <app-icon name="building-2" [size]="14" color="var(--color-success)"></app-icon>
            <span class="text-[var(--color-text-secondary)]">
              Proveedor detectado: <b class="text-[var(--color-text-primary)]">{{ detectedSupplierName() }}</b>
            </span>
          </div>
        }
        @if (importWarnings().length > 0) {
          <div
            class="rounded-lg p-2 text-xs"
            style="background: color-mix(in srgb, var(--color-warning) 10%, var(--color-surface));"
          >
            <div class="flex items-center gap-1.5 font-semibold text-[var(--color-warning)] mb-1">
              <app-icon name="alert-triangle" [size]="13"></app-icon>
              Avisos ({{ importWarnings().length }})
            </div>
            <ul class="list-disc list-inside space-y-0.5 max-h-24 overflow-y-auto text-[var(--color-text-muted)]">
              @for (w of importWarnings(); track w) {
                <li>{{ w }}</li>
              }
            </ul>
          </div>
        }

        <!-- ═══ LÍNEAS DEL IMPORTADOR (u5-20) ═══ -->
        @if (importLinesLoading()) {
          <div class="flex items-center gap-2 py-1.5" role="status">
            <div
              class="w-3.5 h-3.5 border-2 border-[var(--color-primary)] border-t-transparent rounded-full animate-spin shrink-0"
            ></div>
            <span class="text-xs text-[var(--color-text-muted)]">{{ importLinesCopy.loading }}</span>
          </div>
        }
        @for (notice of importLinesNotices(); track notice.kind) {
          <app-alert-banner variant="warning" tone="token" icon="alert-triangle" [heading]="notice.title">
            <p>{{ notice.hint }}</p>
            <ul class="mt-1 list-disc list-inside space-y-0.5 max-h-24 overflow-y-auto break-words">
              @for (label of notice.labels; track $index) {
                <li>{{ label }}</li>
              }
            </ul>
            <div bannerActions class="mt-2">
              <app-button variant="ghost" size="sm" (clicked)="dismissImportLinesNotice(notice)">
                {{ importLinesCopy.dismiss }}
              </app-button>
            </div>
          </app-alert-banner>
        }

        <!-- ═══ POR VINCULAR ═══ -->
        @if (pendingLinks().length > 0) {
          <div>
            <p class="text-xs font-semibold uppercase tracking-wider text-[var(--color-warning)] mb-1.5">
              Por vincular ({{ pendingLinks().length }})
            </p>
            <div class="space-y-2 max-h-72 overflow-y-auto">
              @for (link of pendingLinks(); track link.id) {
                <div
                  class="border rounded-lg p-2 bg-[var(--color-surface)]"
                  style="border-color: color-mix(in srgb, var(--color-warning) 40%, var(--color-border));"
                >
                  <div class="flex items-start gap-2 mb-1.5">
                    <div class="flex-1 min-w-0">
                      <p class="font-medium text-sm text-[var(--color-text-primary)] truncate">
                        {{ link.product_name }}
                      </p>
                      <p class="text-xs text-[var(--color-text-muted)] truncate">
                        @if (link.sku) { SKU: {{ link.sku }} · }
                        Cant: {{ link.quantity }}
                        @if (link.unit_price !== null) { · {{ link.unit_price | currency }} }
                      </p>
                    </div>
                    <span
                      class="shrink-0 text-xs font-semibold px-1.5 py-0.5 rounded-full"
                      [class]="confidenceBadgeClass(link.confidence)"
                    >
                      {{ confidenceLabel(link.confidence) }}
                    </span>
                    <button
                      type="button"
                      class="p-1 rounded-md text-[var(--color-text-muted)] hover:text-[var(--color-danger)] hover:bg-[var(--color-danger)]/10 transition-colors shrink-0"
                      (click)="discardLink(link.id)"
                      aria-label="Descartar línea"
                    >
                      <app-icon name="x" [size]="13"></app-icon>
                    </button>
                  </div>

                  <app-inputsearch
                    placeholder="Buscar producto para vincular..."
                    [debounceTime]="300"
                    (search)="onLinkSearch(link.id, $event)"
                  ></app-inputsearch>

                  @if (linkSearching()[link.id]) {
                    <div class="flex items-center gap-2 py-1.5">
                      <div
                        class="w-3.5 h-3.5 border-2 border-[var(--color-primary)] border-t-transparent rounded-full animate-spin shrink-0"
                      ></div>
                      <span class="text-xs text-[var(--color-text-muted)]">Buscando...</span>
                    </div>
                  }

                  @if (linkResults()[link.id]?.length) {
                    <div
                      class="mt-1 border border-[var(--color-border)] rounded-md max-h-36 overflow-y-auto bg-[var(--color-surface)]"
                    >
                      @for (product of linkResults()[link.id]; track product.id) {
                        <button
                          type="button"
                          class="w-full text-left p-1.5 flex items-center gap-2
                                 hover:bg-[var(--color-primary-light)] transition-colors
                                 border-b border-[var(--color-border)] last:border-b-0 min-h-[40px]"
                          (click)="linkProduct(link, product)"
                        >
                          <div class="flex-1 min-w-0">
                            <p class="text-xs font-medium text-[var(--color-text-primary)] truncate">
                              {{ product.name }}
                            </p>
                            @if (product.sku) {
                              <p class="text-xs text-[var(--color-text-muted)] truncate">
                                SKU: {{ product.sku }}
                              </p>
                            }
                          </div>
                          <app-icon name="link" [size]="13" color="var(--color-primary)" class="shrink-0"></app-icon>
                        </button>
                      }
                    </div>
                  }
                </div>
              }
            </div>
          </div>
        }

        <!-- ═══ ITEMS SELECCIONADOS ═══ -->
        @if (items().length > 0) {
          <div>
            <p class="text-xs font-semibold uppercase tracking-wider text-[var(--color-text-muted)] mb-1.5">
              Productos seleccionados ({{ items().length }})
            </p>

            <div class="space-y-1.5 max-h-60 overflow-y-auto">
              @for (item of items(); track trackByItem(item, $index); let i = $index) {
                <div
                  class="border border-[var(--color-border)] rounded-lg p-2 bg-[var(--color-surface)]"
                >
                  <div class="flex items-center gap-2">
                    <div
                      class="w-8 h-8 rounded-md bg-[var(--color-surface-elevated)] flex items-center justify-center shrink-0 overflow-hidden"
                    >
                      @if (item.product_image_url) {
                        <img
                          [appImage]="item.product_image_url"
                          display="112px"
                          [alt]="item.product_name"
                          class="w-full h-full object-cover"
                        />
                      } @else {
                        <app-icon name="package" [size]="14" color="var(--color-text-muted)"></app-icon>
                      }
                    </div>

                    <div class="flex-1 min-w-0">
                      <p class="font-medium text-sm text-[var(--color-text-primary)] truncate">
                        {{ item.product_name }}
                      </p>
                      @if (item.product_sku) {
                        <p class="text-xs text-[var(--color-text-muted)] truncate">
                          {{ item.product_sku }}
                        </p>
                      }
                    </div>

                    <!-- Quantity -->
                    <app-input
                      type="number"
                      size="sm"
                      [min]="1"
                      [ngModel]="item.dispatched_quantity"
                      (ngModelChange)="onQtyChange(i, $event)"
                      customClasses="w-16"
                    ></app-input>

                    <!-- Line total -->
                    <span class="text-sm font-semibold text-[var(--color-text-primary)] shrink-0 min-w-[60px] text-right">
                      {{ item.unit_price * item.dispatched_quantity | currency }}
                    </span>

                    <!-- Remove -->
                    <button
                      type="button"
                      class="p-1.5 rounded-md text-[var(--color-text-muted)] hover:text-[var(--color-danger)] hover:bg-[var(--color-danger)]/10 transition-colors shrink-0"
                      (click)="removeItem(i)"
                      aria-label="Eliminar producto"
                    >
                      <app-icon name="x" [size]="14"></app-icon>
                    </button>
                  </div>
                </div>
              }
            </div>

            <!-- Totals -->
            <div
              class="rounded-lg mt-2 p-2.5 space-y-1"
              style="background: color-mix(in srgb, var(--color-primary) 6%, var(--color-surface));"
            >
              <div class="flex justify-between text-xs">
                <span class="text-[var(--color-text-secondary)]">Subtotal</span>
                <span class="text-[var(--color-text-primary)]">
                  {{ wizardService.totals().subtotal | currency }}
                </span>
              </div>
              @if (wizardService.totals().tax > 0) {
                <div class="flex justify-between text-xs">
                  <span class="text-[var(--color-text-secondary)]">Impuestos</span>
                  <span class="text-[var(--color-text-primary)]">
                    {{ wizardService.totals().tax | currency }}
                  </span>
                </div>
              }
              <div class="flex justify-between text-sm font-bold pt-1 border-t border-[var(--color-primary)]/15">
                <span class="text-[var(--color-text-primary)]">Total</span>
                <span class="text-[var(--color-primary)]">
                  {{ wizardService.totals().grandTotal | currency }}
                </span>
              </div>
            </div>
          </div>
        } @else if (
          !loading() &&
          !parsing() &&
          !scanning() &&
          searchResults().length === 0 &&
          pendingLinks().length === 0
        ) {
          <app-empty-state
            icon="package"
            title="Sin productos"
            [description]="emptyStateDescription()"
          ></app-empty-state>
        }
      </app-wizard-step-section>

      <!-- ═══ BODEGA + ENTREGA ═══ -->
      <app-wizard-step-section
        icon="warehouse"
        title="Bodega de origen"
        subtitle="Desde qué bodega salen los ítems y cuándo se entregan"
        [dense]="true"
      >
        <form [formGroup]="detailsForm" class="space-y-3">
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
            <app-selector
              label="Bodega de despacho"
              formControlName="dispatch_location_id"
              placeholder="Selecciona bodega..."
              [options]="locationOptions()"
              [required]="true"
            ></app-selector>

            <app-input
              type="date"
              label="Fecha acordada de entrega"
              formControlName="agreed_delivery_date"
            ></app-input>
          </div>

          @if (notesExpanded()) {
            <div class="space-y-2">
              <button
                type="button"
                class="inline-flex items-center gap-1.5 text-xs font-medium
                       text-[var(--color-text-secondary)] hover:text-[var(--color-primary)] transition-colors"
                (click)="notesExpanded.set(false)"
              >
                <app-icon name="sticky-note" [size]="14"></app-icon>
                Notas
                <app-icon name="chevron-up" [size]="14"></app-icon>
              </button>
              <app-textarea
                label="Notas"
                formControlName="notes"
                placeholder="Notas visibles en la remisión..."
                [rows]="2"
              ></app-textarea>
              <app-textarea
                label="Notas internas"
                formControlName="internal_notes"
                placeholder="Notas internas, solo visibles para el equipo..."
                [rows]="2"
              ></app-textarea>
            </div>
          } @else {
            <button
              type="button"
              class="inline-flex items-center gap-1.5 text-xs font-medium
                     text-[var(--color-text-secondary)] hover:text-[var(--color-primary)] transition-colors"
              (click)="notesExpanded.set(true)"
            >
              <app-icon name="sticky-note" [size]="14"></app-icon>
              Agregar notas
              <app-icon name="chevron-down" [size]="14"></app-icon>
            </button>
          }
        </form>
      </app-wizard-step-section>

      <!--
        Verificación obligatoria. Solo aparece si el escaneo con IA precargó los
        ítems: una carga por Excel o manual no debe quedar bloqueada por una
        casilla sobre datos de IA que nunca se generaron.
      -->
      @if (wizardService.aiPrefilled()) {
        <app-ai-review-ack
          #ackBlock
          [(acknowledged)]="wizardService.aiAck"
          [itemCount]="wizardService.items().length"
          entityLabel="ítems del recibo"
        ></app-ai-review-ack>
      }
    </div>
  `,
})
export class ItemPickerStepComponent {
  readonly wizardService = inject(DispatchNoteWizardService);
  private readonly productService = inject(PosProductService);
  private readonly dispatchService = inject(DispatchNotesService);
  private readonly locationsService = inject(LocationsService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly bulkUploadLog = inject(BulkUploadLogService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly documentLinesApi = inject(DocumentLinesApi);

  // --- Líneas del Importador (u5-20, `?import_run&table`) ---
  readonly importLinesCopy = DOCUMENT_LINES_COPY;
  readonly importLinesLoading = signal(false);
  /**
   * «2 líneas sin producto» y los ítems de la importación que siguen sin costo
   * o con cantidad decimal (se van al corregirlos o quitarlos), y los que
   * juntaron unidades con y sin costo. Vacío sin `?import_run`.
   */
  readonly importLinesNotices = computed<DocumentLinesNotice[]>(() => {
    const keys = this.importLineKeys();
    const mixed = this.wizardService.mixedImportCosts();
    const lines = this.wizardService
      .items()
      .map((item) => ({ item, key: documentLineKey(item.product_id, item.product_variant_id) }))
      .filter(({ key }) => keys.has(key))
      .map(({ item, key }) => ({
        key,
        name: documentLineLabel(item.product_name, item.product_variant_id, item.product_sku),
        quantity: item.dispatched_quantity,
        unit_cost: item.unit_price,
        uncosted: pendingMixedUnits(mixed.get(key), item.unit_price, item.dispatched_quantity),
      }));
    const dismissed = this.wizardService.dismissedImportNotices();
    const unmatched = documentLinesNotice(
      this.importUnmatched().filter(
        (row) => !dismissed.has(documentLineDismissal('unmatched', row.row_ref)),
      ),
    );
    return [
      ...(unmatched ? [unmatched] : []),
      ...documentLinesNotices(
        lines,
        this.wizardService.subtype() === 'purchase_receipt'
          ? DOCUMENT_LINES_COPY.unpricedReceiptHint
          : DOCUMENT_LINES_COPY.unpricedDispatchHint,
        dismissed,
      ).map((notice) => (this.wizardService.direction() === 'outbound' ? inTermsOfValue(notice) : notice)),
    ];
  });
  private readonly importUnmatched = signal<readonly ImportDocumentLineUnmatched[]>([]);
  private readonly importLineKeys = signal<ReadonlySet<string>>(new Set());

  // --- Manual search state ---
  readonly searchResults = signal<Product[]>([]);
  readonly loading = signal(false);

  // --- Mode state (Excel/IA only for purchase_receipt) ---
  readonly mode = signal<ImportMode>('manual');
  readonly importEnabled = computed(
    () => this.wizardService.subtype() === 'purchase_receipt',
  );
  readonly effectiveMode = computed<ImportMode>(() =>
    this.importEnabled() ? this.mode() : 'manual',
  );

  // --- Import state ---
  readonly parsing = signal(false);
  readonly scanning = signal(false);
  /** Shared AI progress bar (QUI-1020). */
  readonly aiProgress = injectAiJobProgress({ kind: 'dispatch_receipt' });
  /** Last receipt picked: kept after a failure so retrying needs no new upload. */
  readonly lastAiFile = signal<File | null>(null);
  private aiScanSub: Subscription | null = null;
  readonly detectedSupplierName = signal<string | null>(null);
  readonly importWarnings = signal<string[]>([]);

  // --- Verificación humana de los ítems precargados por IA ---
  private readonly ackBlock = viewChild<AiReviewAckComponent>('ackBlock');
  private lastAckAttention = 0;

  // --- "Por vincular" state ---
  readonly pendingLinks = signal<PendingLink[]>([]);
  readonly linkResults = signal<Record<string, Product[]>>({});
  readonly linkSearching = signal<Record<string, boolean>>({});

  readonly items = computed(() => this.wizardService.items());

  // --- Bodega / fecha / notas (fusionado desde details-step) ---
  readonly locationOptions = signal<SelectorOption[]>([]);
  readonly notesExpanded = signal<boolean>(
    !!(
      this.wizardService.details().notes ||
      this.wizardService.details().internal_notes
    ),
  );
  readonly detailsForm = new FormGroup({
    agreed_delivery_date: new FormControl<string>('', { nonNullable: true }),
    dispatch_location_id: new FormControl<number | null>(null),
    notes: new FormControl<string>('', { nonNullable: true }),
    internal_notes: new FormControl<string>('', { nonNullable: true }),
  });

  private linkCounter = 0;

  /** Flexible header aliases (normalized, lowercase) → suggestion field. */
  private readonly EXCEL_HEADER_ALIASES: Record<
    'product_name' | 'sku' | 'quantity' | 'unit_price',
    string[]
  > = {
    product_name: [
      'nombre',
      'producto',
      'product',
      'name',
      'descripcion',
      'descripción',
      'item',
      'articulo',
      'artículo',
      'detalle',
    ],
    sku: ['sku', 'codigo', 'código', 'code', 'referencia', 'ref', 'cod'],
    quantity: ['cantidad', 'qty', 'cant', 'quantity', 'unidades', 'und', 'uds'],
    unit_price: [
      'precio',
      'precio unitario',
      'precio_unitario',
      'unit_price',
      'price',
      'valor',
      'valor unitario',
      'costo',
      'vr unitario',
      'vr_unitario',
    ],
  };

  constructor() {
    this.seedDetailsForm();
    this.loadLocations();
    this.syncFormToService();
    this.resumeAiScan();
    this.takeImportedLines();

    // El botón "Siguiente" vive en el wizard padre, así que la petición de
    // atención llega por el contador del servicio en vez de un viewChild.
    effect(() => {
      const requested = this.wizardService.aiAckAttention();
      if (requested === this.lastAckAttention) return;
      this.lastAckAttention = requested;
      if (requested > 0) this.ackBlock()?.requestAttention();
    });
  }

  // ==========================================================================
  // Mode selector
  // ==========================================================================

  setMode(mode: ImportMode): void {
    this.mode.set(mode);
  }

  modeButtonClass(mode: ImportMode): string {
    return this.effectiveMode() === mode
      ? 'bg-[var(--color-primary)] text-white shadow-sm'
      : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-primary-light)]';
  }

  emptyStateDescription(): string {
    switch (this.effectiveMode()) {
      case 'excel':
        return 'Sube un archivo Excel para importar los productos del recibo.';
      case 'ai':
        return 'Sube una foto o PDF del recibo para detectar los productos.';
      default:
        return 'Busca y selecciona los productos a despachar.';
    }
  }

  // ==========================================================================
  // Bodega / fecha / notas (fusionado desde details-step)
  // ==========================================================================

  private seedDetailsForm(): void {
    const d = this.wizardService.details();
    // Default HOY (fecha LOCAL) cuando aún no hay fecha acordada.
    const agreedDeliveryDate = d.agreed_delivery_date ?? toLocalDateString();
    this.detailsForm.patchValue(
      {
        agreed_delivery_date: agreedDeliveryDate,
        dispatch_location_id: d.dispatch_location_id ?? null,
        notes: d.notes ?? '',
        internal_notes: d.internal_notes ?? '',
      },
      { emitEvent: false },
    );
    // Empuja el default al servicio (el seed usa emitEvent:false, así que
    // syncFormToService no lo propagaría) para que review-step concuerde.
    if (!d.agreed_delivery_date) {
      this.wizardService.setDetails({ agreed_delivery_date: agreedDeliveryDate });
    }
  }

  private loadLocations(): void {
    this.locationsService
      .getLocations({ is_active: true })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: ApiResponse<InventoryLocation[]>) => {
          const locations = response.data ?? [];
          this.locationOptions.set(
            locations.map((loc) => ({
              value: loc.id,
              label: loc.name,
              description: loc.code || undefined,
            })),
          );
        },
        error: () => this.locationOptions.set([]),
      });
  }

  private syncFormToService(): void {
    this.detailsForm.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((values) => {
        const locId = values.dispatch_location_id ?? undefined;
        const selected = this.locationOptions().find((o) => o.value === locId);
        this.wizardService.setDetails({
          agreed_delivery_date: values.agreed_delivery_date || undefined,
          dispatch_location_id: locId,
          dispatch_location_name: selected?.label || undefined,
          notes: values.notes || undefined,
          internal_notes: values.internal_notes || undefined,
        });
      });
  }

  // ==========================================================================
  // Manual search (unchanged)
  // ==========================================================================

  onSearch(query: string): void {
    if (!query || !query.trim()) {
      this.searchResults.set([]);
      return;
    }
    this.loading.set(true);
    this.productService
      .searchProducts({ search: query.trim(), include_stock: true }, 1, 10)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result: any) => {
          this.searchResults.set(result.products || []);
          this.loading.set(false);
        },
        error: () => {
          this.searchResults.set([]);
          this.loading.set(false);
        },
      });
  }

  addProduct(product: Product): void {
    const price = Number(product.final_price || product.price) || 0;

    // Avoid duplicate adds (same product_id + variant_id).
    const variantId = product.product_variants?.[0]?.id;
    if (this.itemExists(Number(product.id), variantId)) return;

    // Calculate tax from product tax assignments.
    let taxRate = 0;
    if (product.tax_assignments?.length) {
      for (const assignment of product.tax_assignments) {
        const rates = assignment.tax_categories?.tax_rates || [];
        for (const rate of rates) {
          taxRate += Number(rate.rate) || 0;
        }
      }
    }
    // `tax_amount_unit` es POR UNIDAD: precio unitario × tarifa, sin cantidad.
    // `totals` lo multiplica por `dispatched_quantity`, así que componerlo acá
    // lo contaría dos veces en cuanto el usuario suba la cantidad.
    const taxAmountUnit = price * (taxRate / 100);

    const item: WizardItem = {
      product_id: Number(product.id),
      product_name: product.name,
      product_sku: product.sku,
      product_image_url: product.image_url || product.image,
      product_variant_id: variantId,
      requires_serial_numbers: !!product.requires_serial_numbers,
      ordered_quantity: 1,
      pending_quantity: 9999,
      dispatched_quantity: 1,
      unit_price: price,
      discount_amount: 0,
      tax_amount_unit: taxAmountUnit,
    };

    this.wizardService.addItem(item);
    this.searchResults.set([]);
  }

  onQtyChange(index: number, value: number | string | null): void {
    const n = typeof value === 'string' ? parseInt(value, 10) : (value ?? 0);
    this.wizardService.updateFreeItemQuantity(index, isNaN(n) ? 0 : n);
  }

  removeItem(index: number): void {
    this.wizardService.removeItem(index);
  }

  trackByItem(item: WizardItem, index: number): string {
    return `${item.product_id}-${item.product_variant_id ?? 'none'}-${index}`;
  }

  // ==========================================================================
  // IA — receipt scan (async: enqueue → wait with progress bar)
  // ==========================================================================

  /**
   * Sube el recibo y lo escanea con IA. `AiScanJobService` encola el job y
   * espera con backoff, alimenta la barra compartida y emite UNA sola vez el
   * `ReceiptScanResult`; `scanning()` permanece activo durante todo el proceso.
   * Si falla, la barra explica la causa por categoría y el archivo se conserva
   * para reintentar. `takeUntilDestroyed` corta la espera si el paso se destruye.
   */
  onAiSelected(event: Event, input: HTMLInputElement): void {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    this.lastAiFile.set(file);
    this.runAiScan(file);
  }

  /** Retries the last receipt without asking for the file again. */
  retryAiScan(): void {
    const file = this.lastAiFile();
    if (file) this.runAiScan(file);
  }

  private runAiScan(file: File): void {
    this.trackAiScan(
      this.dispatchService.scanReceipt(file, { progress: this.aiProgress }),
    );
  }

  /** QUI-1020: re-attaches to a scan that was running before a reload. */
  private resumeAiScan(): void {
    if (!this.importEnabled()) return;
    const resumed = this.dispatchService.resumeReceiptScan({
      progress: this.aiProgress,
    });
    if (!resumed) return;
    this.mode.set('ai');
    this.trackAiScan(resumed);
  }

  private trackAiScan(scan$: Observable<ReceiptScanResult>): void {
    this.scanning.set(true);
    this.aiScanSub?.unsubscribe();
    this.aiScanSub = scan$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.scanning.set(false);
          this.lastAiFile.set(null);
          this.aiProgress.reset();
          this.applyScanResult(result);
        },
        // The panel explains the failure by category and offers «Intentar de
        // nuevo»; the picked file stays in `lastAiFile`.
        error: () => this.scanning.set(false),
      });
  }

  private applyScanResult(result: ReceiptScanResult): void {
    this.detectedSupplierName.set(result.supplier_name ?? null);
    this.importWarnings.set(result.warnings ?? []);
    const suggestions = (result.items ?? []).map(
      (it: ReceiptScanItem): ReceiptSuggestion => ({
        product_name: it.product_name,
        sku: it.sku,
        quantity: it.quantity,
        unit_price: it.unit_price,
        matched_product_id: it.matched_product_id,
        matched_variant_id: it.matched_variant_id,
        confidence: it.match_confidence,
      }),
    );
    // IA carries backend matches; unmatched go straight to "por vincular".
    this.ingest(suggestions, { autoMatchBySku: false });
    const total = suggestions.length;
    if (total === 0) {
      this.toast.warning('El recibo no arrojó líneas de producto.');
    } else {
      this.toast.success(`Recibo escaneado: ${total} línea(s) detectada(s).`);
      // Exige verificación humana antes de avanzar. Se reinicia el check
      // porque estos son datos nuevos: un escaneo previo ya verificado no
      // debe dar por buenos los ítems que acaban de llegar.
      this.wizardService.aiPrefilled.set(true);
      this.wizardService.aiAck.set(false);
    }
  }

  // ==========================================================================
  // Líneas del Importador (u5-20)
  // ==========================================================================

  /**
   * `?import_run&table` llega de «Llevar a la remisión» (u3-16): las líneas
   * emparejadas entran con el producto que ya vinculó el servidor, las
   * repetidas se suman en una (el paso lleva una línea por producto), las que
   * no tienen producto quedan en el aviso con su etiqueta y la importación se
   * cierra (`handed-off`, 0 escrituras del Importador). La remisión la crea la
   * persona con el flujo de hoy.
   *
   * `wizardService.placedImport` recuerda que ya entraron: volver al paso solo
   * repite el aviso y pide otra vez el cierre (idempotente: reintenta uno que
   * falló). Si la persona salió antes de que cargaran, entran al volver aunque
   * haya agregado ítems a mano. Cambiar el tipo vacía los ítems y las trae
   * otra vez. Las cargas del Importador no van al registro de cargas masivas:
   * su rastro es la importación. Sin los parámetros, el paso es el de hoy (D4).
   */
  private takeImportedLines(): void {
    const handoff = readDocumentLinesHandoff(this.route.snapshot.queryParams);
    if (!handoff) return;
    const importKey = `${handoff.public_id}/${handoff.table_id}`;
    const placed = this.wizardService.placedImport() === importKey;
    this.importLinesLoading.set(true);
    this.documentLinesApi
      .lines(handoff)
      .pipe(
        switchMap((view) => {
          const merged = mergeDocumentLines(placed ? [] : view.lines);
          return this.lookUpUnpriced(merged.lines).pipe(
            map((lookup) => ({ view, merged, ...lookup })),
          );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: ({ view, merged, products, failed }) => {
          this.importLinesLoading.set(false);
          if (view.lines.length === 0 && view.unmatched.length === 0) {
            void clearDocumentLinesHandoff(this.router, this.route);
            this.toast.warning(DOCUMENT_LINES_COPY.empty);
            return;
          }
          if (!placed) {
            // Los avisos cerrados eran de lo que ya estaba; lo que llega avisa.
            this.wizardService.dismissedImportNotices.set(new Set());
            const joined = this.placeImportedLines(merged, products);
            this.wizardService.placedImport.set(importKey);
            this.wizardService.pendingImportMarks.set(this.marksToAsk(merged.lines, products));
            if (view.lines.length > 0) {
              this.toast.success(
                DOCUMENT_LINES_COPY.loaded(view.lines.length, merged.merged + joined),
              );
            }
            if (failed > 0) this.toast.warning(DOCUMENT_LINES_COPY.lookupError(failed));
          }
          this.markImportedItems(
            importKey,
            new Set(merged.lines.filter((l) => l.unit_cost == null && !!l.sku?.trim()).map((l) => l.product_id)),
          );
          this.importUnmatched.set(view.unmatched);
          this.importLineKeys.set(
            new Set(view.lines.map((line) => documentLineKey(line.product_id, line.product_variant_id))),
          );
          this.handOffImport(handoff);
        },
        error: (err: unknown) => {
          this.importLinesLoading.set(false);
          if (!documentLinesRefused(err)) {
            // Un fallo pasajero deja la URL: volver al paso lo reintenta.
            this.toast.error(DOCUMENT_LINES_COPY.readRetryStep);
            return;
          }
          void clearDocumentLinesHandoff(this.router, this.route);
          this.toast.error(documentLinesErrorMessage(err, DOCUMENT_LINES_COPY.readError));
        },
      });
  }

  /**
   * One item per line. A product that is already an item (added by hand while
   * the lines loaded) adds the quantity instead of dropping the line, and
   * keeps its price when the line brings no cost (or 0). Costs come in cents
   * (`mergeDocumentLines`), like the column of the document: the server refuses
   * more than 4 decimals. Returns how many joined.
   */
  private placeImportedLines(
    { lines, uncosted }: ReturnType<typeof mergeDocumentLines>,
    products: ReadonlyMap<ImportDocumentLine, Product>,
  ): number {
    const items = [...this.wizardService.items()];
    const indexes = new Map(
      items.map((item, i) => [documentLineKey(item.product_id, item.product_variant_id), i]),
    );
    const mixed = new Map(this.wizardService.mixedImportCosts());
    let joined = 0;
    for (const line of lines) {
      const cost = line.unit_cost;
      const key = documentLineKey(line.product_id, line.product_variant_id);
      const index = indexes.get(key);
      const prior = index === undefined ? undefined : items[index];
      const units = mixedCostUnits(line, uncosted.get(key) ?? 0, prior && {
        quantity: prior.dispatched_quantity,
        unit_cost: prior.unit_price,
        uncosted: pendingMixedUnits(mixed.get(key), prior.unit_price, prior.dispatched_quantity),
      });
      if (units > 0) mixed.set(key, { units, unit_cost: cost || (prior?.unit_price ?? 0) });
      else mixed.delete(key);
      if (index !== undefined) {
        const item = items[index];
        const quantity = sumQuantities(item.dispatched_quantity, line.quantity);
        const unitPrice = cost || item.unit_price;
        items[index] = {
          ...item,
          ordered_quantity: quantity,
          dispatched_quantity: quantity,
          unit_price: unitPrice,
          // Per unit and proportional to the price (`addProduct`).
          tax_amount_unit:
            item.unit_price > 0 ? (item.tax_amount_unit * unitPrice) / item.unit_price : 0,
        };
        joined++;
        continue;
      }
      const product = products.get(line);
      items.push({
        product_id: line.product_id,
        product_name: documentLineName(line),
        product_sku: line.sku ?? undefined,
        product_image_url: product?.image_url || product?.image,
        product_variant_id: line.product_variant_id,
        requires_serial_numbers: !!product?.requires_serial_numbers,
        ordered_quantity: line.quantity,
        pending_quantity: 9999,
        dispatched_quantity: line.quantity,
        unit_price: cost ?? roundMoney(this.catalogPrice(product, line.product_variant_id)),
        discount_amount: 0,
        tax_amount_unit: 0,
      });
    }
    this.wizardService.items.set(items);
    this.wizardService.mixedImportCosts.set(mixed);
    return joined;
  }

  /**
   * The lines with cost enter without asking the catalog; their «S/N» mark and
   * image, like the ones of the Excel load, arrive right after, without holding
   * the lines. Never touches the value. It outlives the step («Siguiente» must
   * not lose them) and ends when the note no longer has this import. The first
   * failure stops it, so a throttled catalog is not insisted on. The products
   * left without their mark (not asked, or not among the results) are told at
   * the end, and coming back to the step asks only for them. `justAsked`: the
   * ones the search of their value did not find a moment ago.
   */
  private markImportedItems(importKey: string, justAsked: ReadonlySet<number> = new Set()): void {
    if (this.wizardService.importMarksLoading() === importKey) return;
    const inNote = () => this.wizardService.placedImport() === importKey;
    const warn = () => {
      if (inNote()) this.warnUnmarkedItems();
    };
    const kept = new Set(this.wizardService.items().map((item) => item.product_id));
    const asked = [...this.wizardService.pendingImportMarks()]
      .filter(([id, search]) => !!search && kept.has(id) && !justAsked.has(id))
      .slice(0, IMPORT_MARK_LOOKUPS);
    if (asked.length === 0) return warn();
    this.wizardService.importMarksLoading.set(importKey);
    from(asked)
      .pipe(
        mergeMap(
          ([productId, search]) =>
            this.searchCatalog(search).pipe(
              map((products) => ({ productId, search, product: products.find((p) => Number(p?.id) === productId) })),
            ),
          IMPORT_PRICE_LOOKUPS,
        ),
        takeWhile(inNote),
        finalize(() => this.wizardService.importMarksLoading.update((key) => (key === importKey ? null : key))),
        takeUntilDestroyed(this.wizardService.destroyRef),
      )
      .subscribe({
        next: ({ productId, search, product }) => {
          this.wizardService.pendingImportMarks.update((pending) => {
            const next = new Map(pending);
            next.delete(productId);
            // Not among the results: it goes last, behind the ones not asked yet.
            if (!product) next.set(productId, search);
            return next;
          });
          if (!product) return;
          this.wizardService.items.update((items) =>
            items.map((item) =>
              item.product_id === productId
                ? {
                    ...item,
                    requires_serial_numbers:
                      item.requires_serial_numbers || !!product.requires_serial_numbers,
                    product_image_url: item.product_image_url || product.image_url || product.image,
                  }
                : item,
            ),
          );
        },
        error: warn,
        complete: warn,
      });
  }

  /** What to search for each product of `lines` that is not in `found`; empty when the line has neither code nor name. */
  private marksToAsk(
    lines: readonly ImportDocumentLine[],
    found: ReadonlyMap<ImportDocumentLine, Product>,
  ): Map<number, string> {
    const searches = new Map<number, string>();
    for (const line of lines) {
      if (!found.has(line) && !searches.get(line.product_id)) {
        searches.set(line.product_id, line.sku?.trim() || line.name?.trim() || '');
      }
    }
    return searches;
  }

  private warnUnmarkedItems(): void {
    const pending = this.wizardService.pendingImportMarks();
    const count = new Set(
      this.wizardService.items().flatMap((item) => (pending.has(item.product_id) ? [item.product_id] : [])),
    ).size;
    if (count > 0) this.toast.warning(serialsUnknown(count));
  }

  /**
   * The value of a line without cost. The search does not bring the variants,
   * and the cost and price of the base product are not theirs: a variant stays
   * at 0, with its notice. A purchase receipt takes the catalog COST: its price
   * becomes the inventory cost, so a sale price would inflate it (0 lets the
   * server keep the current cost). The other types take the sale price, like
   * the Excel load of this step (`itemFromProduct`).
   */
  private catalogPrice(product: Product | undefined, variantId?: number): number {
    if (!product || variantId != null) return 0;
    if (this.wizardService.subtype() === 'purchase_receipt') return Number(product.cost) || 0;
    return Number(product.final_price || product.price) || 0;
  }

  /**
   * The catalog product of each line without cost, looked up by its SKU a few
   * at a time (an import can bring thousands). It must be the product the
   * server matched; else the line has none. `failed` counts the lines whose
   * value could not be asked (a cut, a throttle): that is not «sin costo».
   */
  private lookUpUnpriced(
    lines: readonly ImportDocumentLine[],
  ): Observable<{ products: Map<ImportDocumentLine, Product>; failed: number }> {
    return from(lines.filter((line) => line.unit_cost == null && !!line.sku?.trim())).pipe(
      mergeMap(
        (line) =>
          this.searchCatalog(line.sku!.trim()).pipe(
            map((products) => ({
              line,
              product: products.find((p) => Number(p.id) === line.product_id),
              failed: false,
            })),
            // A variant never takes its value from this search.
            catchError(() =>
              of({ line, product: undefined, failed: line.product_variant_id == null }),
            ),
          ),
        IMPORT_PRICE_LOOKUPS,
      ),
      reduce(
        (found, { line, product, failed }) => {
          if (product) found.products.set(line, product);
          if (failed) found.failed++;
          return found;
        },
        { products: new Map<ImportDocumentLine, Product>(), failed: 0 },
      ),
    );
  }

  dismissImportLinesNotice(notice: DocumentLinesNotice): void {
    this.wizardService.dismissedImportNotices.update(
      (closed) =>
        new Set([...closed, ...notice.keys.map((key) => documentLineDismissal(notice.kind, key))]),
    );
  }

  /** Sin atarlo al paso: salir de él no debe cancelar el cierre. */
  private handOffImport(handoff: ImportDocumentLinesHandoff): void {
    firstValueFrom(this.documentLinesApi.handedOff(handoff)).catch((err: unknown) =>
      this.toast.warning(documentLinesHandOffWarning(err)),
    );
  }

  // ==========================================================================
  // Excel — client-side parse (SheetJS)
  // ==========================================================================

  async onExcelSelected(event: Event, input: HTMLInputElement): Promise<void> {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    const ext = '.' + (file.name.split('.').pop()?.toLowerCase() ?? '');
    if (!['.xlsx', '.xls', '.csv'].includes(ext)) {
      this.toast.error('Selecciona un archivo .xlsx, .xls o .csv válido.');
      return;
    }

    // QUI-1004 — repeated-file warning (same store and upload type, scoped
    // by the backend): «Cancelar» (default) imports nothing.
    this.parsing.set(true);
    const file_hash = await this.bulkUploadLog.fingerprint(file);
    const proceed = await this.bulkUploadLog.confirmFileIsNew(
      'dispatch_notes',
      file_hash,
    );
    if (!proceed) {
      this.parsing.set(false);
      return;
    }

    const reader = new FileReader();
    reader.onload = async (e: any) => {
      try {
        const xlsx = await import('xlsx');
        const wb: XLSX.WorkBook = xlsx.read(e.target.result, { type: 'binary' });
        const ws = wb.Sheets[wb.SheetNames[0]];
        const rows = xlsx.utils.sheet_to_json(ws, { header: 1 }) as any[][];
        this.parsing.set(false);

        if (!rows || rows.length < 2) {
          this.toast.error('El archivo debe tener encabezados y al menos una fila.');
          return;
        }

        const headerMap = this.mapExcelHeaders(rows[0] as any[]);
        if (headerMap.product_name === undefined) {
          this.toast.error('No se encontró una columna de nombre/producto.');
          return;
        }

        const suggestions: ReceiptSuggestion[] = [];
        const warnings: string[] = [];
        let totalRows = 0;
        let failedRows = 0;
        for (let i = 1; i < rows.length; i++) {
          const row = rows[i] as any[];
          if (!row || row.length === 0) continue;
          if (row.every((value) => String(value ?? '').trim() === '')) continue;
          totalRows++;
          const name = this.cell(row, headerMap.product_name);
          if (!name) {
            failedRows++;
            continue;
          }
          const qty = this.toNumber(this.cell(row, headerMap.quantity));
          const price = this.toNumber(this.cell(row, headerMap.unit_price));
          if (qty === null || qty <= 0) {
            warnings.push(`Fila ${i + 1}: "${name}" sin cantidad válida (se usa 1).`);
          }
          suggestions.push({
            product_name: name,
            sku: this.cell(row, headerMap.sku) || null,
            quantity: qty !== null && qty > 0 ? qty : 1,
            unit_price: price,
            matched_product_id: null,
            matched_variant_id: null,
            confidence: 'none',
          });
        }

        if (suggestions.length === 0) {
          this.toast.warning('No se encontraron filas con productos.');
          return;
        }

        this.detectedSupplierName.set(null);
        this.importWarnings.set(warnings);
        // QUI-1004 — registered against the note once it is created.
        this.wizardService.addExcelUpload({
          file_name: file.name,
          file_hash,
          total_rows: totalRows,
          failed_rows: failedRows,
          loaded_rows: suggestions.length,
        });
        // Excel has no backend match → auto-match by exact SKU, rest to "por vincular".
        this.ingest(suggestions, { autoMatchBySku: true });
        this.toast.success(`Excel procesado: ${suggestions.length} línea(s).`);
      } catch {
        this.parsing.set(false);
        this.toast.error('No se pudo leer el archivo Excel.');
      }
    };
    reader.onerror = () => {
      this.parsing.set(false);
      this.toast.error('Error al leer el archivo.');
    };
    reader.readAsBinaryString(file);
  }

  private mapExcelHeaders(rawHeaders: any[]): Partial<
    Record<'product_name' | 'sku' | 'quantity' | 'unit_price', number>
  > {
    const map: Partial<
      Record<'product_name' | 'sku' | 'quantity' | 'unit_price', number>
    > = {};
    rawHeaders.forEach((h, index) => {
      if (h === undefined || h === null) return;
      const normalized = String(h).trim().toLowerCase();
      (Object.keys(this.EXCEL_HEADER_ALIASES) as Array<keyof typeof this.EXCEL_HEADER_ALIASES>).forEach(
        (field) => {
          if (map[field] !== undefined) return;
          const aliases = this.EXCEL_HEADER_ALIASES[field];
          if (aliases.includes(normalized) || aliases.some((a) => normalized.includes(a))) {
            map[field] = index;
          }
        },
      );
    });
    return map;
  }

  private cell(row: any[], index: number | undefined): string {
    if (index === undefined) return '';
    const v = row[index];
    return v === undefined || v === null ? '' : String(v).trim();
  }

  private toNumber(raw: string): number | null {
    if (!raw) return null;
    // Strip currency symbols / thousand separators, tolerate comma decimals.
    const cleaned = raw.replace(/[^0-9.,-]/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.');
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }

  // ==========================================================================
  // Resolution flow (shared by IA + Excel)
  // ==========================================================================

  private ingest(
    suggestions: ReceiptSuggestion[],
    opts: { autoMatchBySku: boolean },
  ): void {
    const unmatched: ReceiptSuggestion[] = [];
    for (const s of suggestions) {
      if (s.matched_product_id != null) {
        this.addSuggestionDirect(s);
      } else {
        unmatched.push(s);
      }
    }

    if (!opts.autoMatchBySku) {
      this.queuePending(unmatched);
      return;
    }

    const withSku = unmatched.filter((s) => !!s.sku && !!s.sku.trim());
    const withoutSku = unmatched.filter((s) => !(s.sku && s.sku.trim()));

    if (withSku.length === 0) {
      this.queuePending(withoutSku);
      return;
    }

    forkJoin(
      withSku.map((s) =>
        this.runSearch(s.sku!.trim()).pipe(map((products) => ({ s, products }))),
      ),
    )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((results) => {
        const stillPending = [...withoutSku];
        for (const { s, products } of results) {
          const exact = products.find(
            (p) => (p.sku || '').trim().toLowerCase() === s.sku!.trim().toLowerCase(),
          );
          if (exact && !this.itemExists(Number(exact.id), exact.product_variants?.[0]?.id)) {
            this.wizardService.addItem(this.itemFromProduct(exact, s.quantity, s.unit_price));
          } else if (exact) {
            // exact match but already added — skip.
          } else {
            stillPending.push(s);
          }
        }
        this.queuePending(stillPending);
      });
  }

  /** Add a suggestion that already carries a backend `matched_product_id`. */
  private addSuggestionDirect(s: ReceiptSuggestion): void {
    const productId = s.matched_product_id!;
    const variantId = s.matched_variant_id ?? undefined;
    if (this.itemExists(productId, variantId)) return;
    const qty = s.quantity > 0 ? s.quantity : 1;
    const price = s.unit_price != null && s.unit_price >= 0 ? s.unit_price : 0;
    this.wizardService.addItem({
      product_id: productId,
      product_name: s.product_name,
      product_sku: s.sku ?? undefined,
      product_variant_id: variantId,
      requires_serial_numbers: false,
      ordered_quantity: qty,
      pending_quantity: 9999,
      dispatched_quantity: qty,
      unit_price: price,
      discount_amount: 0,
      tax_amount_unit: 0,
    });
  }

  /** Push suggestions to the "por vincular" list and prefill their searches. */
  private queuePending(suggestions: ReceiptSuggestion[]): void {
    if (suggestions.length === 0) return;
    const links: PendingLink[] = suggestions.map((s) => ({
      id: `lnk-${++this.linkCounter}`,
      product_name: s.product_name,
      sku: s.sku,
      quantity: s.quantity > 0 ? s.quantity : 1,
      unit_price: s.unit_price,
      confidence: s.confidence,
    }));
    this.pendingLinks.update((cur) => [...cur, ...links]);
    // Prefill each row with a best-effort search (sku first, then name).
    for (const link of links) {
      this.prefillLink(link);
    }
  }

  private prefillLink(link: PendingLink): void {
    const query = (link.sku && link.sku.trim()) || link.product_name;
    if (!query) return;
    this.setLinkSearching(link.id, true);
    this.runSearch(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((products) => {
        this.setLinkResults(link.id, products);
        this.setLinkSearching(link.id, false);
      });
  }

  onLinkSearch(id: string, query: string): void {
    if (!query || !query.trim()) {
      this.setLinkResults(id, []);
      return;
    }
    this.setLinkSearching(id, true);
    this.runSearch(query.trim())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((products) => {
        this.setLinkResults(id, products);
        this.setLinkSearching(id, false);
      });
  }

  /** Resolve a pending line to a chosen catalog product → WizardItem. */
  linkProduct(link: PendingLink, product: Product): void {
    const variantId = product.product_variants?.[0]?.id;
    if (!this.itemExists(Number(product.id), variantId)) {
      this.wizardService.addItem(
        this.itemFromProduct(product, link.quantity, link.unit_price, link.sku),
      );
    }
    this.discardLink(link.id);
  }

  discardLink(id: string): void {
    this.pendingLinks.update((cur) => cur.filter((l) => l.id !== id));
    this.linkResults.update((cur) => {
      const next = { ...cur };
      delete next[id];
      return next;
    });
    this.linkSearching.update((cur) => {
      const next = { ...cur };
      delete next[id];
      return next;
    });
  }

  // ==========================================================================
  // Helpers
  // ==========================================================================

  private runSearch(query: string) {
    return this.searchCatalog(query).pipe(catchError(() => of([] as Product[])));
  }

  private searchCatalog(query: string): Observable<Product[]> {
    return this.productService
      .searchProducts({ search: query, include_stock: true }, 1, 8)
      .pipe(map((result: any) => (result?.products ?? []) as Product[]));
  }

  private itemFromProduct(
    product: Product,
    quantity: number,
    unitPrice: number | null,
    skuFallback?: string | null,
  ): WizardItem {
    const variantId = product.product_variants?.[0]?.id;
    const qty = quantity > 0 ? quantity : 1;
    const price =
      unitPrice != null && unitPrice >= 0
        ? unitPrice
        : Number(product.final_price || product.price) || 0;
    return {
      product_id: Number(product.id),
      product_name: product.name,
      product_sku: product.sku || skuFallback || undefined,
      product_image_url: product.image_url || product.image,
      product_variant_id: variantId,
      requires_serial_numbers: !!product.requires_serial_numbers,
      ordered_quantity: qty,
      pending_quantity: 9999,
      dispatched_quantity: qty,
      unit_price: price,
      discount_amount: 0,
      tax_amount_unit: 0,
    };
  }

  private itemExists(productId: number, variantId?: number): boolean {
    return this.wizardService
      .items()
      .some((i) => i.product_id === productId && i.product_variant_id === variantId);
  }

  private setLinkResults(id: string, products: Product[]): void {
    this.linkResults.update((cur) => ({ ...cur, [id]: products }));
  }

  private setLinkSearching(id: string, value: boolean): void {
    this.linkSearching.update((cur) => ({ ...cur, [id]: value }));
  }

  confidenceLabel(c: 'high' | 'low' | 'none'): string {
    return c === 'high' ? 'Alta' : c === 'low' ? 'Baja' : 'Sin match';
  }

  confidenceBadgeClass(c: 'high' | 'low' | 'none'): string {
    if (c === 'high') {
      return 'bg-[color-mix(in_srgb,var(--color-success)_18%,transparent)] text-[var(--color-success)]';
    }
    if (c === 'low') {
      return 'bg-[color-mix(in_srgb,var(--color-warning)_18%,transparent)] text-[var(--color-warning)]';
    }
    return 'bg-[var(--color-surface-elevated)] text-[var(--color-text-muted)]';
  }
}
