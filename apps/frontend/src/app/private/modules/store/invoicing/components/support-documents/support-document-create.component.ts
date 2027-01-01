import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  FormArray,
  FormBuilder,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { describeApiFailure } from '../../utils/invoicing-errors.util';
import { supportAttachmentProblem } from './support-document-status.util';
import { SupportDocumentService } from '../../services/support-document.service';
import { SuppliersService } from '../../../inventory/services/suppliers.service';
import { SupplierFormModalComponent } from '../../../inventory/suppliers/components/supplier-form-modal.component';
import type {
  CreateSupplierDto,
  Supplier,
  UpdateSupplierDto,
} from '../../../inventory/interfaces';
import {
  PAYMENT_FORM_CASH,
  PAYMENT_FORM_CREDIT,
  PAYMENT_MEANS_OPTIONS,
} from '../invoice-create/invoice-dian-catalogs';
import type { InvoiceItem, InvoiceTax } from '../../interfaces/invoice.interface';
import type {
  CreateSupportDocumentDto,
  PurchaseOrderSupportDraft,
  PurchaseOrderSupportDraftItem,
  PurchaseOrderSupportDraftTax,
  SupportClosedDeclaration,
  SupportDocumentAdjustmentSource,
  SupportDocumentDetail,
  SupportDocumentItemDto,
  SupportDocumentLineRate,
  SupportDocumentEmissionOutcome,
  SupportDocumentRow,
  SupportDocumentType,
  SupportFormOptions,
  SupportMissingField,
  UpdateSupportDocumentDto,
} from '../../interfaces/support-document.interface';
import {
  ButtonComponent,
  FileUploadDropzoneComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  TextareaComponent,
  ToastService,
} from '../../../../../../shared/components/index';
import type { SelectorOption } from '../../../../../../shared/components/selector/selector.component';
import { SupportDocumentAiPanelComponent } from '../../../../../../shared/components/support-document-assist/support-document-ai-panel.component';
import {
  SupportDocumentGuideComponent,
  missingSummary,
  type SupportDocumentGuideStep,
} from '../../../../../../shared/components/support-document-assist/support-document-guide.component';
import {
  SUPPORT_SCAN_STORE_PATH,
  pickSupportFile,
  unsavedFilesNotice,
  type SupportDocumentScanOutcome,
  type SupportScanVendor,
} from '../../../../../../shared/components/support-document-assist/support-document-scan.service';
import { formatDateOnlyUTC, toLocalDateString } from '../../../../../../shared/utils/date.util';
import { CurrencyFormatService, CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { absorbInclusiveLine, dianLineExtension } from '@money-kernel/dian-money';
import {
  Subscription,
  debounceTime,
  distinctUntilChanged,
  filter,
  finalize,
  firstValueFrom,
  tap,
} from 'rxjs';

const round2 = (n: number): number => Math.round(n * 100) / 100;

interface LineInput {
  quantity?: unknown;
  unit_price?: unknown;
  discount_amount?: unknown;
  /** El precio ya trae el impuesto dentro. */
  is_inclusive?: unknown;
  /** Unidades a las que corresponde el precio (1.000 g a $28.000/kg). */
  price_unit_quantity?: unknown;
}

/**
 * Base e impuesto de la línea con el mismo cálculo del servidor, que tiene la
 * última palabra: divide por la unidad del precio y, si el impuesto va incluido,
 * lo separa en vez de sumarlo.
 */
function lineAmounts(
  line: LineInput,
  rates: readonly { tax_rate: unknown; tax_type?: string; is_inclusive?: boolean }[],
): { base: number; tax: number; iva: number } {
  const { base, quotas } = absorbInclusiveLine({
    gross: dianLineExtension({
      quantity: Number(line.quantity) || 0,
      unit_price: Number(line.unit_price) || 0,
      discount_amount: Number(line.discount_amount) || 0,
      price_unit_quantity: Number(line.price_unit_quantity) || 1,
    }),
    rates: rates.map((rate) => ({
      rate: Number(rate.tax_rate) || 0,
      rate_basis: rate.tax_type === 'ica' ? 'per_mil' : 'percent',
      tax_type: rate.tax_type,
      is_inclusive: rate.is_inclusive ?? line.is_inclusive === true,
    })),
  });
  const total = (items: typeof quotas) =>
    round2(items.reduce((sum, { quota }) => sum + quota.toNumber(), 0));
  return {
    base: base.toNumber(),
    tax: total(quotas),
    iva: total(quotas.filter(({ tax_type }) => tax_type === 'iva')),
  };
}

/** Mismas reglas de vencimiento que el backend (`DUE_DATE_*`), evaluadas en vivo. */
function dueDateGaps(form: {
  issue_date?: unknown;
  due_date?: unknown;
  payment_form?: unknown;
}): SupportMissingField[] {
  const issue = String(form.issue_date ?? '').slice(0, 10);
  const due = String(form.due_date ?? '').slice(0, 10);
  if (form.payment_form === '2' && !due) {
    return [
      {
        code: 'DUE_DATE_REQUIRED',
        field: 'due_date',
        label: 'La compra es a crédito y falta la fecha de vencimiento',
        target: 'review',
      },
    ];
  }
  if (due && issue && due < issue) {
    return [
      {
        code: 'DUE_DATE_BEFORE_ISSUE',
        field: 'due_date',
        label: 'La fecha de vencimiento es anterior a la fecha de emisión',
        target: 'review',
      },
    ];
  }
  return [];
}

const VAT_RATES = [0, 5, 19];

const DECLARATION_LABELS: Record<string, string> = {
  vat: 'IVA',
  inc: 'Impuesto al consumo',
  withholding: 'Retención en la fuente',
  reteiva: 'ReteIVA',
  reteica: 'ReteICA',
  ica: 'ICA',
  exogenous: 'Información exógena',
  income_tax_precierre: 'Renta',
};

const DUE_DATE_CODES = new Set(['DUE_DATE_REQUIRED', 'DUE_DATE_BEFORE_ISSUE']);

/**
 * Form de creación de un documento soporte o nota de ajuste (QUI-682).
 *
 * - `invoice_type` ∈ {support_document, support_adjustment_note}.
 * - `supplier_id` obligatorio para los tipos de soporte (lo exige el backend
 *   en `InvoicingService.loadSupportDocumentSupplier`).
 * - `related_invoice_id` sólo aplica a la nota de ajuste (lo exige
 *   `findAcceptedSupportDocumentOriginal`).
 *
 * El componente es tonto respecto a la DIAN: si el tenant no tiene habilitación
 * `support_document`, el padre ya abrió `InvoicingNotConfiguredComponent` y no
 * debería haber llegado aquí.
 */
@Component({
  selector: 'app-support-document-create',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ModalComponent,
    ButtonComponent,
    InputComponent,
    SelectorComponent,
    TextareaComponent,
    FileUploadDropzoneComponent,
    IconComponent,
    CurrencyPipe,
    SupplierFormModalComponent,
    SupportDocumentAiPanelComponent,
    SupportDocumentGuideComponent,
  ],
  template: `
    <app-modal
      [(isOpen)]="isOpenModel"
      (cancel)="onClose()"
      [title]="modalTitle()"
      size="lg"
      [dialog]="true"
      [canClose]="canCloseModal"
    >
      @if (canFillWithAi()) {
        <app-support-document-ai-panel
          class="px-4 pt-4"
          [path]="scanPath"
          [disabled]="submitting()"
          (scanned)="onScanned($event)"
        ></app-support-document-ai-panel>
      }
      <!-- Lo que se escriba durante la lectura lo borraría la propuesta. -->
      <form
        [formGroup]="form"
        (ngSubmit)="onSubmit()"
        class="space-y-4 p-4"
        [class.opacity-60]="reading()"
        [attr.inert]="reading() ? '' : null"
      >
        @if (isPoMode()) {
          @if (draftLoading()) {
            <p class="text-sm text-text-secondary" role="status">Consultando la orden de compra…</p>
          } @else if (draftError(); as error) {
            <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-error/30 bg-error-light p-3 text-sm text-error" role="alert">
              <span>{{ error }}</span>
              <app-button variant="outline" size="sm" [disabled]="submitting()" (clicked)="retryDraft()">Reintentar</app-button>
            </div>
          }

          @if (draft(); as d) {
            @if (activeDocument(); as active) {
              <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning-light p-3 text-sm text-text-primary" role="alert">
                <span>Esta orden ya tiene el documento soporte N° {{ active.invoice_number }} vigente.</span>
                <button
                  type="button"
                  class="font-medium text-primary underline"
                  (click)="viewActiveDocument(active.id)"
                >Ver documento</button>
              </div>
            }

            @if (d.purchase_order.has_supplier_invoice) {
              <div class="flex items-start gap-2 rounded-lg border border-info/30 bg-info-light p-3 text-sm text-text-primary" role="note">
                <app-icon name="info" [size]="16"></app-icon>
                <span>Esta orden ya tiene una factura de compra adjunta (N° {{ d.purchase_order.supplier_invoice_number || 's/n' }}). Si el proveedor ya te facturó, normalmente no necesitas documento soporte; la decisión es tuya.</span>
              </div>
            }

            <div class="rounded-lg border border-border p-3 text-sm">
              <p class="text-xs text-text-secondary">Proveedor (de la orden de compra)</p>
              <p class="font-medium text-text-primary">{{ d.supplier.name }}</p>
              <p class="text-text-secondary">
                NIT/Documento: {{ d.supplier.tax_id || 'Sin documento' }}{{ d.supplier.verification_digit ? '-' + d.supplier.verification_digit : '' }}
              </p>
            </div>
          }
        } @else {
        @if (showGuide()) {
          <app-support-document-guide [steps]="guideSteps()"></app-support-document-guide>
        }
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          @if (!editing() && !adjustmentOf()) {
            <app-selector
              size="lg"
              label="Tipo de documento"
              formControlName="invoice_type"
              [options]="typeOptions"
            ></app-selector>
          }

          <app-selector
            size="lg"
            label="Proveedor"
            formControlName="supplier_id"
            [options]="supplierOptions()"
            placeholder="Seleccione un proveedor"
            [required]="true"
            [disabled]="suppliersLoading() || !!suppliersError() || submitting() || supplierLocked()"
          ></app-selector>
        </div>

        @if (suppliersLoading()) {
          <p class="text-sm text-text-secondary" role="status">Consultando proveedores…</p>
        } @else if (suppliersError(); as error) {
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-error/30 bg-error-light p-3 text-sm text-error" role="alert">
            <span>{{ error }}</span>
            <app-button variant="outline" size="sm" [disabled]="submitting()" (clicked)="retrySuppliers()">Reintentar</app-button>
          </div>
        } @else if (supplierOptions().length === 0) {
          <p class="text-sm text-text-secondary" role="note">No hay proveedores disponibles.</p>
        }
        @if (newVendor(); as vendor) {
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-info/30 bg-info-light p-3 text-sm text-text-primary" role="note" data-testid="new-vendor">
            <span>
              {{ vendor.name || 'El proveedor del documento' }}{{ vendor.document_number ? ' (' + vendor.document_number + ')' : '' }}
              no está en tus proveedores.
              {{
                maySaveSuppliers()
                  ? 'Créalo con los datos leídos o elige otro.'
                  : 'Pide a un administrador que lo cree o elige otro.'
              }}
            </span>
            @if (maySaveSuppliers()) {
              <app-button variant="outline" size="sm" [disabled]="submitting()" (clicked)="createVendor()">Crear proveedor</app-button>
            }
          </div>
        } @else if (canCreateSupplier()) {
          <app-button variant="outline" size="sm" [disabled]="submitting()" (clicked)="createVendor()">
            <app-icon slot="icon" name="plus" [size]="14"></app-icon>
            Crear proveedor
          </app-button>
        }
        }

        @if (supplierMissing().length > 0) {
          <div class="space-y-2 rounded-lg border border-warning/40 bg-warning-light p-3 text-sm" role="alert" data-testid="supplier-missing">
            <p class="font-medium text-text-primary">Faltan datos del proveedor</p>
            <ul class="list-disc space-y-1 pl-5 text-text-primary">
              @for (m of supplierMissing(); track m.label) {
                <li>{{ m.label }}</li>
              }
            </ul>
            <app-button variant="outline" size="sm" [disabled]="submitting()" (clicked)="completeSupplier()">Completar proveedor</app-button>
          </div>
        }
        @if (readinessError(); as error) {
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-error/30 bg-error-light p-3 text-sm text-error" role="alert">
            <span>{{ error }}</span>
            <app-button variant="outline" size="sm" [disabled]="submitting()" (clicked)="loadReadiness()">Reintentar</app-button>
          </div>
        }

        @if (isAdjustment()) {
          @if (adjustmentOf(); as original) {
            <p class="text-sm text-text-secondary" role="note">
              Corrige el documento soporte {{ original.invoice_number }}. Escribe solo lo que se resta; la retención se devuelve en proporción.
            </p>
          } @else {
            <app-input
              size="lg"
              label="ID del documento soporte original"
              type="number"
              formControlName="related_invoice_id"
              [control]="form.controls['related_invoice_id']"
              placeholder="ID del documento soporte aceptado por la DIAN"
              [required]="true"
              min="1"
            ></app-input>
          }
          <p class="text-sm text-text-secondary" role="note" data-testid="adjustment-hints">
            Elige en cada línea el mismo impuesto de la compra. Si ya la pagaste, el saldo a favor queda anotado en su cuenta por pagar: cóbralo o crúzalo tú con el proveedor.
          </p>
          @if (closedDeclarations().length > 0) {
            <div class="space-y-1 rounded-lg border border-warning/40 bg-warning-light p-3 text-sm text-text-primary" role="alert" data-testid="closed-declarations">
              <p class="font-medium">Este documento ya está en declaraciones cerradas</p>
              <ul class="list-disc pl-5">
                @for (d of closedDeclarations(); track d.id) {
                  <li>{{ declarationLabel(d) }}</li>
                }
              </ul>
              <p>La nota no las cambia. Revisa con tu contador si debes corregirlas.</p>
            </div>
          }
        }

        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <app-input
            size="lg"
            label="Fecha de emisión"
            type="date"
            formControlName="issue_date"
            [control]="form.controls['issue_date']"
            [required]="true"
          ></app-input>
          <app-input
            size="lg"
            [label]="onCredit() ? 'Vence' : 'Fecha de pago'"
            type="date"
            [required]="onCredit()"
            formControlName="due_date"
            [control]="form.controls['due_date']"
          ></app-input>
        </div>

        @if (isPoMode()) {
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
            <app-selector
              size="lg"
              label="Forma de pago"
              formControlName="payment_form"
              [options]="paymentFormOptions"
              placeholder="Seleccione la forma de pago"
              [required]="true"
              [disabled]="submitting()"
            ></app-selector>
          </div>
        }

        @if (!isPoMode() && !isAdjustment()) {
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
            <app-selector
              size="lg"
              label="Forma de pago"
              formControlName="payment_form"
              [options]="paymentFormOptions"
              [required]="true"
              [disabled]="submitting()"
            ></app-selector>
            <app-selector
              size="lg"
              label="Medio de pago"
              formControlName="payment_means_code"
              [options]="paymentMeansOptions"
              [required]="true"
              [disabled]="submitting()"
            ></app-selector>
            @if (accountOptions().length > 0) {
              <app-selector
                size="lg"
                label="Cuenta contable del gasto"
                formControlName="expense_account_code"
                [options]="accountOptions()"
                [searchable]="true"
                placeholder="La de siempre"
                [disabled]="submitting()"
              ></app-selector>
            }
          </div>
        }

        <!-- Ítems -->
        <div class="border border-border rounded-lg p-3 space-y-3">
          <div class="flex items-center justify-between">
            <h4 class="text-sm font-medium text-text-primary">Ítems</h4>
            <app-button
              variant="outline"
              size="sm"
              type="button"
              [disabled]="submitting()"
              (clicked)="addItem()"
            >
              <app-icon slot="icon" name="plus" [size]="14"></app-icon>
              Agregar
            </app-button>
          </div>

          <div formArrayName="items" class="space-y-3">
            @for (item of itemsArray.controls; track item; let i = $index) {
              <div [formGroupName]="i" class="border border-border rounded-lg p-3 space-y-2">
                <!-- A.6(a): único botón icon-only sin nombre accesible del módulo
                     (barrido mecánico de 204 usos de app-icon). Sin aria-label un
                     lector de pantalla anuncia «botón» para una acción que
                     destruye la fila entera capturada.
                     OJO: sin acentos graves acá — la plantilla ES un literal
                     delimitado por acentos graves y uno solo la cierra. -->
                <div class="flex items-start gap-2">
                  <div class="min-w-0 flex-1">
                    <app-input
                      size="lg"
                      label="Descripción"
                      formControlName="description"
                      [control]="item.get('description')"
                      placeholder="Descripción del ítem"
                      [required]="true"
                    ></app-input>
                  </div>
                  <button
                    type="button"
                    (click)="removeItem(i)"
                    [disabled]="submitting()"
                    aria-label="Eliminar ítem"
                    class="mt-1 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:text-error focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <app-icon name="x" [size]="16"></app-icon>
                  </button>
                </div>
                <div class="grid grid-cols-2 md:grid-cols-4 gap-2">
                  <app-input
                    size="lg"
                    label="Cantidad"
                    type="number"
                    formControlName="quantity"
                    [control]="item.get('quantity')"
                    [required]="true"
                    min="0.0001"
                    step="any"
                  ></app-input>
                  <app-input
                    size="lg"
                    label="Precio unitario"
                    [currency]="true"
                    [helperText]="priceHint(item.value)"
                    formControlName="unit_price"
                    [control]="item.get('unit_price')"
                    [required]="true"
                  ></app-input>
                  <app-input
                    size="lg"
                    label="Descuento"
                    [currency]="true"
                    formControlName="discount_amount"
                    [control]="item.get('discount_amount')"
                  ></app-input>
                  @if (isPoMode() || lineRates(item.value).length > 1) {
                    <app-input
                      size="lg"
                      [label]="isPoMode() ? 'IVA' : 'Impuestos'"
                      [currency]="true"
                      formControlName="tax_amount"
                      [control]="item.get('tax_amount')"
                      [readonly]="true"
                      [helperText]="isPoMode() ? 'Según las tarifas de la OC' : ratesLabel(item.value)"
                    ></app-input>
                  } @else {
                    <app-selector
                      size="lg"
                      label="Impuesto"
                      formControlName="tax_rate"
                      [options]="taxRateOptions()"
                      [disabled]="submitting()"
                    ></app-selector>
                  }
                </div>
              </div>
            }
          </div>

          @if (itemsArray.length === 0) {
            <div class="text-center py-4 text-text-secondary text-sm">
              Agregue al menos un ítem
            </div>
          }
        </div>

        @if (!isAdjustment()) {
          <section class="space-y-3" aria-label="Retenciones" data-testid="withholdings">
            @if (canUseAutomaticWithholding()) {
              <app-selector
                size="lg"
                label="Retenciones"
                formControlName="withholding_mode"
                [options]="withholdingModeOptions"
                [disabled]="submitting()"
              ></app-selector>
            }
            @if (handWrittenWithholding(); as amount) {
              <p class="text-xs text-warning" role="alert" data-testid="hand-written-withholding">
                Este documento tenía {{ amount | currency }} de retención escritos a mano. Al guardar se cambian por lo que elijas aquí.
              </p>
            }
            @if (!choosingWithholdings()) {
              <p class="text-xs text-text-secondary" role="note">
                Si tu tienda es agente de retención, al emitir se calcula con tu concepto de «Compras», si lo tienes activo.
                Si pagas honorarios o arriendo, revisa antes esa retención con tu contador.
              </p>
            } @else {
              @if (withholdingOptions().length > 0) {
                <app-selector
                  size="lg"
                  [label]="canUseAutomaticWithholding() ? '' : 'Retenciones'"
                  placeholder="Agregar retención"
                  formControlName="withholding_pick"
                  [options]="withholdingOptions()"
                  [searchable]="true"
                  [disabled]="submitting()"
                ></app-selector>
              } @else if (withholdingLines().length === 0) {
                <p class="text-sm text-text-secondary" role="note">Tu tienda no tiene conceptos de retención activos.</p>
              }
              @for (line of withholdingLines(); track line.id) {
                <div class="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-sm">
                  <span class="min-w-0 break-words">{{ line.name }}</span>
                  <span class="flex shrink-0 items-center gap-1 whitespace-nowrap">
                    −{{ line.amount | currency }}
                    <app-button variant="ghost" size="sm" [ariaLabel]="'Quitar ' + line.name" [disabled]="submitting()" (clicked)="removeWithholding(line.id)">
                      <app-icon slot="icon" name="x" [size]="14"></app-icon>
                    </app-button>
                  </span>
                </div>
                @if (line.min_base; as minBase) {
                  <p class="text-xs text-warning">
                    La compra no llega a la base mínima ({{ minBase | currency }}). Quítala si no corresponde.
                  </p>
                }
              }
            }
          </section>
        }

        @if (!isPoMode()) {
          <dl class="ml-auto w-full space-y-1 text-sm sm:max-w-xs" data-testid="totals">
            <div class="flex justify-between"><dt class="text-text-secondary">Subtotal</dt><dd>{{ totals().subtotal | currency }}</dd></div>
            <div class="flex justify-between"><dt class="text-text-secondary">Impuestos</dt><dd>{{ totals().tax | currency }}</dd></div>
            <div class="flex justify-between font-semibold"><dt>Total</dt><dd>{{ totals().total | currency }}</dd></div>
            @if (withholdingLines().length > 0) {
              <div class="flex justify-between"><dt class="text-text-secondary">A pagar al proveedor</dt><dd>{{ totals().payable | currency }}</dd></div>
            }
          </dl>
        }

        @if (isPoMode() && draft(); as d) {
          <div class="rounded-lg border border-border p-3 text-sm space-y-1" role="note">
            <div class="flex justify-between">
              <span class="text-text-secondary">Total de la orden de compra</span>
              <span class="font-medium text-text-primary">{{ d.purchase_order.total_amount | currency }}</span>
            </div>
            <div class="flex justify-between">
              <span class="text-text-secondary">Total del documento soporte</span>
              <span class="font-medium text-text-primary">{{ documentTotal() | currency }}</span>
            </div>
            @if (withholdingLines().length > 0) {
              <div class="flex justify-between">
                <span class="text-text-secondary">A pagar al proveedor</span>
                <span class="font-medium text-text-primary">{{ totals().payable | currency }}</span>
              </div>
            }
          </div>
        }

        @if (isPoMode() && effectiveMissing().length > 0) {
          <div class="rounded-lg border border-warning/40 bg-warning-light p-3 text-sm space-y-2" role="alert">
            <p class="font-medium text-text-primary">Faltan datos para emitir el documento soporte</p>
            <ul class="space-y-1">
              @for (m of effectiveMissing(); track m.code + m.field) {
                <li class="flex flex-wrap items-center justify-between gap-2">
                  <span class="text-text-primary">{{ m.label }}</span>
                  @if (m.target === 'supplier') {
                    <app-button variant="outline" size="sm" [disabled]="submitting()" (clicked)="completeSupplier()">Completar en el proveedor</app-button>
                  }
                </li>
              }
            </ul>
          </div>
        }

        <app-textarea
          label="Notas"
          formControlName="notes"
          [control]="form.controls['notes']"
          placeholder="Observaciones adicionales..."
          [rows]="3"
        ></app-textarea>

        @if (scannedFile(); as attached) {
          <div class="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm" data-testid="scanned-file">
            <app-icon name="file-text" [size]="16"></app-icon>
            <span class="min-w-0 flex-1 truncate">Se adjunta como soporte: {{ attached.name }}</span>
            <app-button variant="ghost" size="sm" [ariaLabel]="'Quitar ' + attached.name" [disabled]="submitting()" (clicked)="removeScannedFile()">
              <app-icon slot="icon" name="x" [size]="14"></app-icon>
            </app-button>
          </div>
        } @else if (!isPoMode() && !isAdjustment()) {
          <app-file-upload-dropzone
            label="Adjuntar soporte del proveedor"
            [helperText]="editing()?.supplier_attachment_key ? 'Reemplaza el soporte actual. PDF, JPG o PNG' : 'PDF, JPG o PNG'"
            accept="application/pdf,image/jpeg,image/png"
            [disabled]="submitting()"
            (fileSelected)="onFile($event)"
            (fileRemoved)="file.set(null)"
          ></app-file-upload-dropzone>
        }

        @if (submitError(); as errorMsg) {
          <div
            class="text-sm text-error bg-error-light border border-error/30 rounded-lg p-3 flex items-start gap-2"
            role="alert"
          >
            <app-icon name="alert-circle" [size]="16"></app-icon>
            <span>{{ errorMsg }}</span>
          </div>
        }

        @if (emissionResult(); as result) {
          <div
            class="text-sm rounded-lg border p-3 flex items-start gap-2"
            [class.border-success]="result.success"
            [class.bg-success-light]="result.success"
            [class.border-error]="!result.success"
            [class.bg-error-light]="!result.success"
            role="status"
          >
            <app-icon [name]="result.success ? 'check-circle' : 'alert-circle'" [size]="16"></app-icon>
            <span>
              @if (result.success) {
                <!-- El envío puede terminar en «sent» (la DIAN aún procesa): solo «accepted» es aceptado. -->
                @if (result.status === 'accepted') {
                  {{ isAdjustment() ? 'La nota de ajuste fue aceptada' : 'El documento soporte fue aceptado' }} por la DIAN.
                } @else {
                  {{ isAdjustment() ? 'La nota de ajuste' : 'El documento soporte' }} se envió a la DIAN. Consulta su estado en el detalle del documento.
                }
              } @else {
                {{ isAdjustment() ? 'La nota de ajuste se creó' : 'El documento soporte se creó' }}, pero todavía no está {{ isAdjustment() ? 'aceptada' : 'aceptado' }} por la DIAN{{ result.message ? ': ' + result.message : '.' }} Puedes revisarlo y reintentar desde el detalle del documento.
              }
            </span>
          </div>
        }
      </form>

      <div slot="footer">
        @if (footerHint(); as hint) {
          <p class="mb-2 text-xs text-text-secondary sm:text-right" role="status" data-testid="footer-hint">{{ hint }}</p>
        }
        <div class="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end sm:gap-3">
          <app-button customClasses="w-full sm:w-auto" variant="outline" [disabled]="submitting()" (clicked)="onClose()">
            {{ emissionResult() ? 'Cerrar' : 'Cancelar' }}
          </app-button>
          @if (!emissionResult()) {
            <app-button
              customClasses="w-full sm:w-auto"
              variant="primary"
              (clicked)="onSubmit()"
              [disabled]="submitBlocked()"
              [loading]="submitting()"
            >
              {{ submitLabel() }}
            </app-button>
          }
        </div>
      </div>
    </app-modal>

    <app-supplier-form-modal
      [isOpen]="supplierModalOpen()"
      [supplier]="supplierForModal()"
      [prefill]="supplierPrefill()"
      [isSubmitting]="supplierSaving()"
      (cancel)="closeSupplierModal()"
      (save)="onSaveSupplier($event)"
    ></app-supplier-form-modal>
  `,
})
export class SupportDocumentCreateComponent {
  readonly isOpen = model.required<boolean>();

  /** ID inicial del proveedor (si el padre lo trae, ej: desde la pantalla del proveedor). */
  readonly initialSupplierId = input<number | null>(null);

  /**
   * Documento soporte aceptado a corregir (QUI-683). Si llega, el form abre
   * como nota de ajuste con el original y su proveedor prellenados.
   */
  readonly adjustmentOf = input<SupportDocumentAdjustmentSource | null>(null);

  /**
   * Orden de compra de origen (QUI-684). Con ella el modal abre en modo OC:
   * proveedor bloqueado, ítems precargados desde el borrador del backend y
   * emisión inmediata.
   */
  readonly purchaseOrderId = input<number | null>(null);

  readonly isPoMode = computed(() => this.purchaseOrderId() != null);

  readonly modalTitle = computed(() =>
    this.isPoMode()
      ? 'Generar documento soporte'
      : this.adjustmentOf()
        ? 'Nueva nota de ajuste'
        : this.editing()
          ? this.correcting()
            ? 'Corregir documento soporte'
            : 'Editar documento soporte'
          : 'Nuevo documento soporte',
  );

  /** Borrador a editar o rechazado a corregir, que conserva su número (QUI-1382). */
  readonly editing = input<SupportDocumentDetail | null>(null);
  readonly correcting = computed(() => this.editing()?.status === 'rejected');

  /** La nota es del proveedor del original; el de una orden, del de la orden. */
  readonly supplierLocked = computed(
    () => !!this.adjustmentOf() || !!this.editing()?.purchase_order,
  );

  readonly created = output<SupportDocumentRow>();

  private fb = inject(FormBuilder);
  private service = inject(SupportDocumentService);
  private suppliersService = inject(SuppliersService);
  private currencyService = inject(CurrencyFormatService);
  private toast = inject(ToastService);
  private readonly auth = inject(AuthFacade);
  private destroyRef = inject(DestroyRef);

  // ── Alta manual y corrección (QUI-1382) ──────────────────
  readonly paymentMeansOptions = PAYMENT_MEANS_OPTIONS;
  readonly withholdingModeOptions: SelectorOption[] = [
    { value: 'auto', label: 'Según la configuración de mi tienda' },
    { value: 'choose', label: 'Elegir retenciones' },
  ];
  private readonly formOptions = signal<SupportFormOptions | null>(null);
  /** Sin las opciones no se sabe si el documento se envía al crearlo. */
  private readonly optionsLoading = signal(false);
  readonly supplierMissing = signal<SupportMissingField[]>([]);
  readonly readinessLoading = signal(false);
  readonly readinessError = signal<string | null>(null);
  readonly closedDeclarations = signal<SupportClosedDeclaration[]>([]);
  readonly file = signal<File | null>(null);
  private readonly withholdingIds = signal<number[]>([]);

  // ── Llenar con IA (QUI-1548) ─────────────────────────────
  readonly scanPath = SUPPORT_SCAN_STORE_PATH;
  private readonly aiPanel = viewChild(SupportDocumentAiPanelComponent);
  /** La IA está leyendo: el formulario espera a que termine o se cancele. */
  readonly reading = computed(() => this.aiPanel()?.scanning() ?? false);
  /** Lo llenó la IA: se crea en borrador aunque la tienda envíe sola. */
  readonly filledWithAi = signal(false);
  /** Proveedor leído que todavía no existe en la tienda. */
  readonly newVendor = signal<SupportScanVendor | null>(null);
  /** El archivo leído, que también queda como soporte. */
  readonly scannedFile = signal<File | null>(null);
  readonly supplierPrefill = signal<Partial<Supplier> | null>(null);

  private issueDate = '';
  private optionsRequest?: Subscription;
  private readinessRequest?: Subscription;
  private declarationsRequest?: Subscription;
  private originalRequest?: Subscription;

  readonly submitting = signal(false);
  readonly submitError = signal<string | null>(null);
  readonly suppliersLoading = signal(false);
  readonly suppliersError = signal<string | null>(null);
  readonly canCloseModal = (): boolean => !this.submitting();

  // ── Modo OC (QUI-684) ────────────────────────────────────
  readonly draft = signal<PurchaseOrderSupportDraft | null>(null);
  readonly draftLoading = signal(false);
  readonly draftError = signal<string | null>(null);
  readonly activeDocument = signal<{ id: number; invoice_number: string } | null>(null);
  private readonly serverMissing = signal<SupportMissingField[]>([]);
  readonly emissionResult = signal<SupportDocumentEmissionOutcome | null>(null);
  readonly supplierModalOpen = signal(false);
  readonly supplierForModal = signal<Supplier | null>(null);
  readonly supplierSaving = signal(false);
  /** Cambia con cada edición del form para que los computed lo lean. */
  private readonly formTick = signal(0);
  private draftRequest?: Subscription;
  private draftGeneration = 0;
  /** Estable por apertura del modal: un doble clic reenvía el mismo id (idempotente). */
  private clientRequestId: string | null = null;

  readonly paymentFormOptions: SelectorOption[] = [
    { value: PAYMENT_FORM_CASH, label: 'Contado' },
    { value: PAYMENT_FORM_CREDIT, label: 'Crédito' },
  ];

  /**
   * Faltantes vigentes: los del servidor, menos los de `review` que el usuario
   * ya corrigió en el form. Los de proveedor / OC solo cambian al re-consultar.
   */
  readonly effectiveMissing = computed<SupportMissingField[]>(() => {
    this.formTick();
    // El vencimiento depende de la forma de pago que el usuario puede cambiar:
    // se evalúa en vivo en lugar de confiar en la foto del servidor.
    const server = this.serverMissing().filter((m) =>
      m.target !== 'review'
        ? true
        : !DUE_DATE_CODES.has(m.code) && this.reviewStillMissing(m),
    );
    return [...server, ...dueDateGaps(this.form.getRawValue())];
  });

  readonly documentTotal = computed(() => {
    this.formTick();
    return this.itemsArray.controls.reduce((sum, c) => {
      const v = c.value as Record<string, unknown>;
      return (
        sum +
        (Number(v['quantity']) || 0) * (Number(v['unit_price']) || 0) -
        (Number(v['discount_amount']) || 0) +
        (Number(v['tax_amount']) || 0)
      );
    }, 0);
  });

  readonly submitDisabled = computed(() => {
    this.formTick();
    if (this.submitting() || this.form.invalid || this.itemsArray.length === 0) {
      return true;
    }
    if (!this.isPoMode()) {
      return (
        this.optionsLoading() ||
        (!this.isAdjustment() &&
          (this.readinessLoading() || this.supplierMissing().length > 0))
      );
    }
    return (
      this.draftLoading() ||
      !this.draft() ||
      this.activeDocument() != null ||
      this.effectiveMissing().length > 0
    );
  });

  readonly isAdjustment = computed(() => {
    this.formTick();
    return this.form.controls['invoice_type'].value === 'support_adjustment_note';
  });
  readonly onCredit = computed(() => {
    this.formTick();
    return (
      !this.isAdjustment() &&
      this.form.controls['payment_form'].value === PAYMENT_FORM_CREDIT
    );
  });

  /** Solo el alta: al editar o ajustar los datos ya existen. */
  readonly canFillWithAi = computed(
    () =>
      this.isOpen() &&
      !this.isPoMode() &&
      !this.editing() &&
      !this.isAdjustment() &&
      !this.emissionResult(),
  );
  /** El servidor rechaza el alta sin este permiso: los gerentes no lo tienen. */
  readonly maySaveSuppliers = computed(() =>
    this.auth.hasPermission('store:inventory:suppliers:create'),
  );
  readonly canCreateSupplier = computed(() => {
    this.formTick();
    return (
      this.maySaveSuppliers() &&
      !this.isPoMode() &&
      !this.isAdjustment() &&
      !this.supplierLocked() &&
      !this.suppliersLoading() &&
      !this.form.controls['supplier_id'].value
    );
  });
  readonly showGuide = computed(
    () => !this.isPoMode() && !this.isAdjustment() && !this.emissionResult(),
  );

  /** Lo que falta en cada paso, en vivo. */
  readonly guideSteps = computed<SupportDocumentGuideStep[]>(() => {
    this.formTick();
    const v = this.form.getRawValue() as Record<string, any>;
    const items = v['items'] as Record<string, unknown>[];
    const supplier = !v['supplier_id']
      ? ['elegir o crear el proveedor']
      : this.supplierMissing().length > 0
        ? ['completar la ficha del proveedor']
        : [];

    const purchase: string[] = [];
    if (this.isAdjustment() && !(Number(v['related_invoice_id']) > 0)) {
      purchase.push('el documento soporte original');
    }
    if (!v['issue_date']) purchase.push('la fecha de emisión');
    if (items.length === 0) {
      purchase.push('agregar al menos un ítem');
    } else {
      if (items.some((it) => String(it['description'] ?? '').trim().length < 2)) {
        purchase.push('la descripción de cada ítem');
      }
      if (items.some((it) => !(Number(it['quantity']) > 0))) {
        purchase.push('la cantidad');
      }
      if (
        items.some((it) => it['unit_price'] == null || it['unit_price'] === '') ||
        items.every((it) => !(Number(it['unit_price']) > 0))
      ) {
        purchase.push('el precio');
      }
    }

    const payment: string[] = [];
    if (!this.isAdjustment()) {
      if (!v['payment_form']) payment.push('la forma de pago');
      if (!v['payment_means_code']) payment.push('el medio de pago');
      if (v['payment_form'] === PAYMENT_FORM_CREDIT && !v['due_date']) {
        payment.push('la fecha de vencimiento');
      }
    }
    return [
      { title: 'Proveedor', missing: supplier },
      { title: 'Compra', missing: purchase },
      { title: 'Pago', missing: payment },
    ];
  });

  /**
   * El botón solo se apaga mientras algo carga: con datos pendientes se deja
   * pulsar y el aviso dice cuáles son. Desde una orden sigue como siempre.
   */
  readonly submitBlocked = computed(() =>
    this.isPoMode()
      ? this.submitDisabled()
      : this.submitting() ||
        this.reading() ||
        this.optionsLoading() ||
        this.readinessLoading(),
  );

  readonly footerHint = computed(() => {
    if (this.isPoMode() || this.emissionResult()) return '';
    return (
      missingSummary(this.guideSteps()) ||
      (this.filledWithAi()
        ? 'Queda en borrador. Lo envías a la DIAN desde su detalle.'
        : '')
    );
  });

  readonly submitLabel = computed(() => {
    if (this.isPoMode()) return 'Generar documento soporte';
    if (this.editing()) return 'Guardar';
    if (this.filledWithAi() && !this.isAdjustment()) return 'Crear borrador';
    const name = this.isAdjustment() ? 'nota de ajuste' : 'documento soporte';
    return this.formOptions()?.auto_emit ? 'Crear y enviar a la DIAN' : `Crear ${name}`;
  });

  readonly accountOptions = computed<SelectorOption[]>(() =>
    (this.formOptions()?.accounts ?? []).map(({ code, name }) => ({
      value: code,
      label: `${code} · ${name}`,
    })),
  );

  /** Impuestos de la compra que ajusta la nota. */
  private readonly originalTaxes = signal<InvoiceTax[]>([]);
  private readonly documentTaxes = computed<InvoiceTax[]>(
    () => this.editing()?.invoice_taxes ?? this.originalTaxes(),
  );

  /** 0, 5 y 19 %, más las tarifas del documento que se corrige o se ajusta. */
  readonly taxRateOptions = computed<SelectorOption[]>(() => {
    const own = this.documentTaxes().map((tax) => ({
      value: Number(tax.tax_rate),
      label: `${tax.tax_name} ${Number(tax.tax_rate)} %`,
    }));
    const base = VAT_RATES.map((rate) => ({
      value: rate,
      label: rate === 0 ? 'Sin impuesto' : `IVA ${rate} %`,
    }));
    const extra = own.filter(
      (option, index) =>
        !VAT_RATES.includes(option.value) &&
        own.findIndex((other) => other.value === option.value) === index,
    );
    return [...base, ...extra];
  });

  /** Las ya elegidas en el documento se conservan como lista. */
  readonly canUseAutomaticWithholding = computed(
    () => !Array.isArray(this.editing()?.supplier_withholdings),
  );
  readonly choosingWithholdings = computed(() => {
    this.formTick();
    return (
      !this.canUseAutomaticWithholding() ||
      this.form.controls['withholding_mode'].value === 'choose'
    );
  });
  readonly withholdingOptions = computed<SelectorOption[]>(() =>
    (this.formOptions()?.withholding_concepts ?? [])
      .filter((concept) => !this.withholdingIds().includes(concept.id))
      .map((concept) => ({
        value: concept.id,
        label: `${concept.name} (${round2(concept.rate * 10000) / 100} %)`,
      })),
  );
  private readonly amounts = computed(() => {
    this.formTick();
    return this.itemsArray.controls.reduce(
      (sum, control) => {
        const line = control.getRawValue() as Record<string, unknown>;
        const { base, tax, iva } = lineAmounts(line, this.effectiveRates(line));
        return {
          subtotal: round2(sum.subtotal + base),
          tax: round2(sum.tax + tax),
          iva: round2(sum.iva + iva),
        };
      },
      { subtotal: 0, tax: 0, iva: 0 },
    );
  });
  /** Retención sin concepto de un documento anterior a QUI-1382. */
  readonly handWrittenWithholding = computed(() =>
    this.canUseAutomaticWithholding()
      ? Number(this.editing()?.withholding_amount) || 0
      : 0,
  );
  /** Vista previa: el servidor recalcula con la misma tarifa al guardar. */
  readonly withholdingLines = computed(() => {
    if (this.isAdjustment() || !this.choosingWithholdings()) return [];
    const { subtotal, iva } = this.amounts();
    const concepts = this.formOptions()?.withholding_concepts;
    return this.withholdingIds().map((id) => {
      const concept = concepts?.find((candidate) => candidate.id === id);
      if (!concept) {
        const saved = this.editing()?.supplier_withholdings?.find(
          (line) => line.concept_id === id,
        );
        const name = saved?.name ?? 'Retención';
        return {
          id,
          name: concepts ? `${name} (ya no disponible, quítala)` : name,
          amount: saved?.amount ?? 0,
          min_base: 0,
        };
      }
      const base = concept.withholding_type === 'reteiva' ? iva : subtotal;
      return {
        id,
        name: concept.name,
        amount: round2(base * concept.rate),
        min_base: subtotal < concept.min_base ? concept.min_base : 0,
      };
    });
  });
  readonly totals = computed(() => {
    const { subtotal, tax } = this.amounts();
    const total = round2(subtotal + tax);
    const withheld = this.withholdingLines().reduce((sum, line) => sum + line.amount, 0);
    return { subtotal, tax, total, payable: round2(total - withheld) };
  });

  /**
   * Marca si el usuario tocó manualmente el `supplier_id`. El `effect()` de
   * sincronización con `initialSupplierId` se aborta en cuanto el usuario
   * elige un proveedor distinto — evita pisar la selección manual cuando el
   * padre re-emite el mismo `initialSupplierId`.
   */
  private readonly supplierTouchedByUser = signal(false);

  readonly supplierOptions = signal<SelectorOption[]>([]);
  private supplierRequest?: Subscription;
  private supplierRequestGeneration = 0;

  readonly typeOptions: SelectorOption[] = [
    { value: 'support_document', label: 'Documento soporte' },
    {
      value: 'support_adjustment_note',
      label: 'Nota de ajuste al documento soporte',
    },
  ];

  form: FormGroup;

  constructor() {
    this.currencyService.loadCurrency();

    this.form = this.fb.group({
      invoice_type: ['support_document' as SupportDocumentType, Validators.required],
      supplier_id: [this.initialSupplierId() ?? null, Validators.required],
      related_invoice_id: [null as number | null],
      issue_date: [toLocalDateString(), Validators.required],
      due_date: [''],
      payment_form: [null as string | null],
      payment_means_code: ['10'],
      expense_account_code: [''],
      withholding_mode: ['auto'],
      withholding_pick: [null as number | null],
      notes: [''],
      items: this.fb.array([]),
    });

    this.form.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.syncDerivedTaxes();
        this.formTick.update((n) => n + 1);
      });

    // Elegir una retención la agrega a la lista y deja el selector vacío.
    this.form.controls['withholding_pick'].valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((id) => {
        if (id == null || id === '') return;
        this.withholdingIds.update((ids) =>
          ids.includes(Number(id)) ? ids : [...ids, Number(id)],
        );
        this.form.controls['withholding_pick'].setValue(null);
      });

    this.form.controls['payment_form'].valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((form) => {
        // En modo OC lo avisa la lista de faltantes.
        const due = this.form.controls['due_date'];
        due.setValidators(
          form === PAYMENT_FORM_CREDIT && !this.isPoMode() ? Validators.required : null,
        );
        due.updateValueAndValidity({ emitEvent: false });
      });

    // La tarifa oficial depende de la fecha de la compra.
    this.form.controls['issue_date'].valueChanges
      .pipe(distinctUntilChanged(), takeUntilDestroyed(this.destroyRef))
      .subscribe((date) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) return;
        this.moveCashDueDate(date);
        if (this.isOpen()) this.loadFormOptions(date);
      });

    // Cuando cambia a nota de ajuste, related_invoice_id se vuelve obligatorio.
    this.form.controls['invoice_type'].valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((type) => {
        const ctrl = this.form.controls['related_invoice_id'];
        if (type === 'support_adjustment_note') {
          ctrl.setValidators([Validators.required, Validators.min(1)]);
        } else {
          ctrl.clearValidators();
          ctrl.setValue(null, { emitEvent: false });
          this.setOriginalTaxes([]);
        }
        ctrl.updateValueAndValidity({ emitEvent: false });
        this.loadReadiness();
      });

    // Original escrito a mano: el mismo aviso que al abrir la nota desde él.
    this.form.controls['related_invoice_id'].valueChanges
      .pipe(
        filter(() => this.isOpen() && !this.adjustmentOf()),
        tap(() => {
          this.declarationsRequest?.unsubscribe();
          this.originalRequest?.unsubscribe();
          this.closedDeclarations.set([]);
          this.setOriginalTaxes([]);
          this.submitError.set(null);
        }),
        debounceTime(400),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((id) => {
        if (this.isOpen() && !this.adjustmentOf() && Number(id) > 0) {
          this.loadClosedDeclarations(Number(id));
          this.loadOriginalTaxes(Number(id));
        }
      });

    // Si el usuario selecciona manualmente un proveedor, marcamos el flag
    // para que el `effect()` de abajo deje de pisarlo.
    this.form.controls['supplier_id'].valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((value) => {
        const initial = this.initialSupplierId();
        if (value != null && value !== initial) {
          this.supplierTouchedByUser.set(true);
        }
        if (value != null) this.newVendor.set(null);
        this.loadReadiness();
      });

    // Si llega un initialSupplierId después de creado el form (input() tarda),
    // reflejarlo en el control. Sólo se aplica si el usuario no ha tocado
    // manualmente el proveedor — si no, pisaríamos su selección.
    effect(() => {
      const id = this.initialSupplierId();
      if (id != null && !this.supplierTouchedByUser()) {
        this.form.controls['supplier_id'].setValue(id);
      }
    });

    let wasOpen = false;
    effect(() => {
      const open = this.isOpen();
      if (open === wasOpen) return;
      wasOpen = open;
      untracked(() => {
        if (open) {
          this.reset();
          this.loadSuppliers();
          this.openManual();
        } else {
          this.cancelSupplierLoad();
          this.reset();
        }
      });
    });

    // Modo OC: al abrir, el borrador (proveedor, ítems, faltantes) viene del
    // backend. Va DESPUÉS del efecto genérico: ese hace `reset()` al abrir y
    // borraría lo que este carga.
    let wasOpenForPo = false;
    effect(() => {
      const open = this.isOpen();
      const poId = this.purchaseOrderId();
      if (open === wasOpenForPo) return;
      wasOpenForPo = open;
      untracked(() => {
        if (open && poId != null) {
          this.clientRequestId = this.newRequestId();
          this.enablePoValidators();
          this.loadDraft(poId, true);
        } else {
          this.cancelDraftLoad();
        }
      });
    });
  }

  get itemsArray(): FormArray {
    return this.form.get('items') as FormArray;
  }

  // ── Suppliers ────────────────────────────────────────────
  private loadSuppliers(): void {
    // En modo OC el proveedor es el de la orden: no hay selector que poblar.
    if (this.isPoMode()) return;
    this.cancelSupplierLoad();
    const generation = ++this.supplierRequestGeneration;
    this.suppliersLoading.set(true);
    this.suppliersError.set(null);
    this.supplierOptions.set([]);
    // Sin `state` filter: la UI padre restringe a activos, pero el form
    // admite cualquiera para no romper documentos viejos (mismo razonamiento
    // que `InvoicingService.loadSupportDocumentSupplier`).
    this.supplierRequest = this.suppliersService
      .getSuppliers({ limit: 200 } as any)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          if (generation !== this.supplierRequestGeneration || !this.isOpen()) return;
          const list = (response?.data ?? []) as Array<{
            id: number;
            name: string;
            tax_id?: string;
          }>;
          this.supplierOptions.set(
            list.map((s) => ({
              value: s.id,
              label: s.tax_id ? `${s.name} (${s.tax_id})` : s.name,
            })),
          );
          this.suppliersLoading.set(false);
        },
        error: (error: unknown) => {
          if (generation !== this.supplierRequestGeneration || !this.isOpen()) return;
          this.supplierOptions.set([]);
          this.suppliersLoading.set(false);
          this.suppliersError.set(
            describeApiFailure(error).message ?? 'No se pudieron consultar los proveedores.',
          );
        },
      });
  }

  retrySuppliers(): void {
    if (this.submitting()) return;
    this.loadSuppliers();
  }

  private cancelSupplierLoad(): void {
    this.supplierRequestGeneration++;
    this.supplierRequest?.unsubscribe();
    this.supplierRequest = undefined;
    this.suppliersLoading.set(false);
  }

  // ── Items ────────────────────────────────────────────────
  addItem(): void {
    if (this.submitting()) return;
    this.itemsArray.push(this.buildItemGroup());
  }

  private buildItemGroup(v?: Partial<PurchaseOrderSupportDraftItem>): FormGroup {
    return this.fb.group({
      description: [v?.description ?? '', [Validators.required, Validators.minLength(2)]],
      quantity: [v?.quantity ?? 1, [Validators.required, Validators.min(0.0001)]],
      unit_code: [null as string | null],
      unit_price: [v?.unit_price ?? 0, [Validators.required, Validators.min(0)]],
      discount_amount: [v?.discount_amount ?? 0],
      tax_amount: [v?.tax_amount ?? 0],
      tax_rate: [0],
      product_id: [v?.product_id ?? null],
      product_variant_id: [v?.product_variant_id ?? null],
      is_inclusive: [false],
      price_unit_quantity: [1],
      // Tarifas de la OC (modo OC). Sin ellas el servidor rechaza la cuota.
      taxes: this.fb.control<PurchaseOrderSupportDraftTax[]>(v?.taxes ?? []),
    });
  }

  lineRates(line: Record<string, unknown>): PurchaseOrderSupportDraftTax[] {
    return (line['taxes'] as PurchaseOrderSupportDraftTax[] | null) ?? [];
  }

  ratesLabel(line: Record<string, unknown>): string {
    return this.lineRates(line)
      .map((tax) => `${tax.tax_name} ${Number(tax.tax_rate)} %`)
      .join(' + ');
  }

  /** Desde una orden de compra, o con varios impuestos, mandan sus tarifas. */
  private effectiveRates(line: Record<string, unknown>): SupportDocumentLineRate[] {
    const rates = this.lineRates(line);
    if (this.isPoMode() || rates.length > 1) return rates;
    const tax_rate = Number(line['tax_rate']) || 0;
    // Una tarifa 0 % guardada en la línea no es lo mismo que no llevar impuesto.
    const known = tax_rate > 0 ? [...rates, ...this.documentTaxes()] : rates;
    // Primero el impuesto de la propia línea: IVA e INC pueden tener igual tarifa.
    const own = known.find(
      (tax) => Number(tax.tax_rate) === tax_rate,
    );
    if (tax_rate <= 0 && !own) return [];
    return [
      { tax_name: own?.tax_name ?? 'IVA', tax_rate, tax_type: own?.tax_type ?? 'iva' },
    ];
  }

  /** Aclara un precio que no es el de una unidad sin impuesto. */
  priceHint(line: Record<string, unknown>): string {
    const per = Number(line['price_unit_quantity']) || 1;
    return [
      line['is_inclusive'] === true && this.effectiveRates(line).length > 0
        ? 'Impuesto incluido'
        : '',
      per > 1 ? `Por cada ${per} unidades` : '',
    ]
      .filter(Boolean)
      .join(' · ');
  }

  /**
   * Modo OC, o línea con varios impuestos al corregir: la cuota es de solo
   * lectura y sale de sus tarifas sobre la base editada; así no queda una cuota
   * vieja si cambian cantidad o precio.
   */
  private syncDerivedTaxes(): void {
    for (const group of this.itemsArray.controls) {
      const line = group.getRawValue() as Record<string, unknown>;
      const rates = this.lineRates(line);
      if (!this.isPoMode() && rates.length < 2) continue;
      const derived = lineAmounts(line, rates).tax;
      if (Number(line['tax_amount']) !== derived) {
        group.get('tax_amount')?.setValue(derived, { emitEvent: false });
      }
    }
  }

  /** Línea con sus tarifas, no con una cuota fija. */
  private toPurchaseOrderItem(it: Record<string, unknown>): SupportDocumentItemDto {
    const rates = this.lineRates(it).map((t) => ({
      tax_name: t.tax_name,
      tax_rate: Number(t.tax_rate),
      ...(t.tax_type ? { tax_type: t.tax_type } : {}),
      ...(t.is_inclusive === undefined ? {} : { is_inclusive: t.is_inclusive }),
    }));
    return {
      description: String(it['description'] ?? ''),
      quantity: Number(it['quantity']),
      ...(it['unit_code'] ? { unit_code: String(it['unit_code']) } : {}),
      unit_price: Number(it['unit_price']),
      discount_amount: Number(it['discount_amount']) || 0,
      ...(rates.length > 0
        ? { taxes: rates, is_inclusive: it['is_inclusive'] === true }
        : { tax_amount: 0 }),
    };
  }

  removeItem(index: number): void {
    if (this.submitting()) return;
    this.itemsArray.removeAt(index);
  }

  // ── Submit ──────────────────────────────────────────────
  onSubmit(): void {
    if (this.submitting() || this.reading()) return;
    const pending = this.isPoMode() ? '' : missingSummary(this.guideSteps());
    if (pending || this.form.invalid || this.itemsArray.length === 0) {
      this.form.markAllAsTouched();
      if (!this.isPoMode()) {
        this.submitError.set(pending || 'Revisa los campos marcados en rojo.');
      }
      return;
    }
    if (this.isPoMode()) {
      this.submitFromPurchaseOrder();
      return;
    }
    if (this.submitDisabled()) return;
    void this.submitManual();
  }

  private async submitManual(): Promise<void> {
    this.submitting.set(true);
    this.submitError.set(null);
    const editing = this.editing();
    let saved: SupportDocumentRow;
    try {
      const response = await firstValueFrom(
        editing
          ? this.service.update(editing.id, this.updatePayload(), this.correcting())
          : this.service.create(this.createPayload()),
      );
      if (!response?.success || !response.data) {
        this.submitError.set(response?.message ?? 'No se pudo guardar el documento soporte.');
        this.submitting.set(false);
        return;
      }
      saved = response.data;
    } catch (error) {
      this.handleManualError(error);
      this.submitting.set(false);
      return;
    }

    const file = this.file();
    if (file) {
      // El documento ya quedó guardado: un adjunto que falla no lo deshace.
      try {
        await firstValueFrom(this.service.uploadAttachment(saved.id, file));
      } catch {
        this.toast.warning(
          'El documento quedó guardado, pero el soporte no se pudo adjuntar. Adjúntalo desde el detalle.',
        );
      }
    }
    if (!editing && !this.formOptions()) {
      this.toast.warning(
        'El documento quedó guardado sin enviar a la DIAN. Envíalo desde el detalle.',
      );
    }
    this.submitting.set(false);
    this.created.emit(saved);
    const { emission } = saved as unknown as { emission?: SupportDocumentEmissionOutcome };
    if (emission) this.emissionResult.set(emission);
    else this.onClose();
  }

  private createPayload(): CreateSupportDocumentDto {
    const raw = this.form.getRawValue();
    const is_note = raw.invoice_type === 'support_adjustment_note';
    return {
      ...this.commonPayload(),
      invoice_type: raw.invoice_type,
      supplier_id: Number(raw.supplier_id),
      issue_date: raw.issue_date,
      items: this.itemsPayload(),
      ...(is_note
        ? { related_invoice_id: Number(raw.related_invoice_id) }
        : this.purchasePayload()),
      client_request_id: this.clientRequestId ?? undefined,
      // Lo que propuso la IA lo confirma una persona antes de ir a la DIAN.
      ...(this.formOptions()?.auto_emit && (is_note || !this.filledWithAi())
        ? { emit_immediately: true }
        : {}),
    };
  }

  private updatePayload(): UpdateSupportDocumentDto {
    const raw = this.form.getRawValue();
    return {
      ...this.commonPayload(),
      supplier_id: Number(raw.supplier_id),
      issue_date: raw.issue_date,
      notes: raw.notes ?? '',
      items: this.itemsPayload(),
      ...this.purchasePayload(),
      expense_account_code: raw.expense_account_code ?? '',
    };
  }

  private commonPayload() {
    const raw = this.form.getRawValue();
    return {
      due_date: raw.due_date || undefined,
      notes: raw.notes || undefined,
    };
  }

  private purchasePayload() {
    const raw = this.form.getRawValue();
    return {
      payment_form: raw.payment_form,
      payment_means_code: raw.payment_means_code,
      expense_account_code: raw.expense_account_code || undefined,
      ...(this.choosingWithholdings()
        ? { withholding_concept_ids: this.withholdingIds() }
        : {}),
    };
  }

  private itemsPayload(): SupportDocumentItemDto[] {
    return (this.itemsArray.getRawValue() as Record<string, unknown>[]).map((it) => {
      const product = {
        ...(it['product_id'] ? { product_id: Number(it['product_id']) } : {}),
        ...(it['product_variant_id']
          ? { product_variant_id: Number(it['product_variant_id']) }
          : {}),
      };
      if (this.lineRates(it).length > 1) {
        return { ...product, ...this.toPurchaseOrderItem(it) };
      }
      const taxes = this.effectiveRates(it);
      return {
        ...product,
        description: String(it['description'] ?? ''),
        quantity: Number(it['quantity']),
        ...(it['unit_code'] ? { unit_code: String(it['unit_code']) } : {}),
        unit_price: Number(it['unit_price']),
        discount_amount: Number(it['discount_amount']) || 0,
        ...(taxes.length > 0
          ? { taxes, is_inclusive: it['is_inclusive'] === true }
          : { tax_amount: 0 }),
      };
    });
  }

  private handleManualError(error: unknown): void {
    const failure = describeApiFailure(error);
    const missing = (failure.details as { missing?: SupportMissingField[] } | null)?.missing;
    if (failure.errorCode === 'INVOICING_SUPPORT_PO_001' && Array.isArray(missing)) {
      this.supplierMissing.set(missing);
      this.submitError.set('Completa los datos del proveedor para continuar.');
      return;
    }
    this.submitError.set(this.extractError(error));
  }

  /** Alta manual, corrección y nota: opciones, documento a editar y avisos. */
  private openManual(): void {
    if (this.isPoMode()) {
      this.loadFormOptions(this.form.controls['issue_date'].value);
      return;
    }
    this.clientRequestId = this.newRequestId();
    const editing = this.editing();
    if (editing) this.applyDocument(editing);
    this.loadFormOptions(this.form.controls['issue_date'].value);
    const original = this.adjustmentOf();
    if (original) {
      this.setOriginalTaxes(original.invoice_taxes ?? []);
      this.loadClosedDeclarations(original.id);
    } else this.loadReadiness();
  }

  private applyDocument(document: SupportDocumentDetail): void {
    const taxes = document.invoice_taxes ?? [];
    for (const item of document.invoice_items ?? document.items ?? []) {
      this.itemsArray.push(
        this.itemFromDocument(
          item,
          taxes.filter((tax) => tax.invoice_item_id === item.id),
          taxes.filter((tax) => tax.invoice_item_id == null),
        ),
        { emitEvent: false },
      );
    }
    this.withholdingIds.set(
      (document.supplier_withholdings ?? []).map((line) => line.concept_id),
    );
    const { payment_form, payment_means_code } = document as {
      payment_form?: string | null;
      payment_means_code?: string | null;
    };
    this.form.patchValue({
      supplier_id: document.supplier_id ?? document.supplier?.id ?? null,
      issue_date: String(document.issue_date).slice(0, 10),
      due_date: document.due_date ? String(document.due_date).slice(0, 10) : '',
      payment_form: payment_form ?? PAYMENT_FORM_CASH,
      payment_means_code: payment_means_code ?? '10',
      expense_account_code: document.expense_account_code ?? '',
      notes: document.notes ?? '',
    });
  }

  /** `own` son los impuestos guardados en la línea; vacío si van en la cabecera. */
  private itemFromDocument(
    item: InvoiceItem,
    own: InvoiceTax[],
    header: InvoiceTax[],
  ): FormGroup {
    const quantity = Number(item.quantity) || 0;
    const unit_price = Number(item.unit_price) || 0;
    const discount_amount = Number(item.discount_amount) || 0;
    const price_unit_quantity = Number(item.price_unit_quantity) || 1;
    // Su único impuesto: el de la línea o, si lleva cuota, el de la cabecera.
    const zero_rated = header.length === 1 && Number(header[0].tax_rate) === 0;
    const candidates =
      own.length > 0 ? own : Number(item.tax_amount) > 0 || zero_rated ? header : [];
    const single = candidates.length === 1 ? candidates[0] : undefined;
    const is_inclusive = (single?.is_inclusive ?? item.is_inclusive) === true;
    const { base: net } = lineAmounts(
      { quantity, unit_price, discount_amount, price_unit_quantity },
      [],
    );
    // Con el impuesto incluido, la base es lo que queda al quitarlo del precio.
    const base = is_inclusive ? net - Number(item.tax_amount) : net;
    const percent = base > 0 ? (Number(item.tax_amount) / base) * 100 : 0;
    // La tarifa guardada más cercana: la cuota de la línea viene redondeada.
    const tax_rate =
      own.length > 0 || single
        ? Number((single ?? own[0]).tax_rate)
        : this.taxRateOptions()
            .map((option) => Number(option.value))
            .reduce((best, rate) =>
              Math.abs(rate - percent) < Math.abs(best - percent) ? rate : best,
            );
    const group = this.buildItemGroup({
      description: item.description || item.product_name,
      quantity,
      unit_price,
      discount_amount,
      product_id: item.product_id,
      product_variant_id: (item as { product_variant_id?: number }).product_variant_id,
      tax_amount: Number(item.tax_amount) || 0,
      taxes: (zero_rated && own.length === 0 ? header : own).map((tax) => ({
        tax_name: tax.tax_name,
        tax_rate: Number(tax.tax_rate),
        tax_type: tax.tax_type,
        tax_amount: Number(tax.tax_amount),
        // Varios impuestos pueden mezclar uno incluido y otro adicional.
        ...(own.length > 1 && tax.is_inclusive != null
          ? { is_inclusive: tax.is_inclusive }
          : {}),
      })),
    });
    group.patchValue(
      { tax_rate, is_inclusive, price_unit_quantity, unit_code: item.unit_code ?? null },
      { emitEvent: false },
    );
    return group;
  }

  /**
   * De contado se paga el día de la emisión: al cambiarla, la fecha de pago la
   * acompaña. Si no, corregir con la fecha de hoy fallaba por vencimiento.
   */
  private moveCashDueDate(date: string): void {
    const previous = this.issueDate;
    this.issueDate = date;
    const due = this.form.controls['due_date'];
    if (!due.value || due.value !== previous) return;
    if (this.form.controls['payment_form'].value === PAYMENT_FORM_CREDIT) return;
    due.setValue(date);
  }

  /** Una línea no puede quedar con una tarifa que solo tenía otra compra. */
  private setOriginalTaxes(taxes: InvoiceTax[]): void {
    this.originalTaxes.set(taxes);
    const offered = new Set(this.taxRateOptions().map((option) => option.value));
    for (const line of this.itemsArray.controls) {
      const rate = line.get('tax_rate');
      if (rate && !offered.has(Number(rate.value))) rate.setValue(0);
    }
  }

  /** Original escrito a mano. Si no se puede leer, el servidor valida la nota. */
  private loadOriginalTaxes(id: number): void {
    this.originalRequest?.unsubscribe();
    this.originalRequest = this.service
      .getById(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => {
          if (data && String(data.invoice_type) === 'support_document') {
            this.setOriginalTaxes(data.invoice_taxes ?? []);
          }
        },
        error: () => undefined,
      });
  }

  private loadFormOptions(date: string): void {
    this.optionsRequest?.unsubscribe();
    this.optionsLoading.set(true);
    this.optionsRequest = this.service
      .getFormOptions(date)
      .pipe(
        finalize(() => this.optionsLoading.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (response) => this.formOptions.set(response?.data ?? null),
        error: (error: unknown) =>
          this.submitError.set(
            describeApiFailure(error).message ??
              'No se pudieron cargar las cuentas y retenciones.',
          ),
      });
  }

  /** Qué le falta a la ficha del proveedor elegido. La nota ya tiene sus datos. */
  loadReadiness(): void {
    this.readinessRequest?.unsubscribe();
    this.supplierMissing.set([]);
    this.readinessError.set(null);
    this.readinessLoading.set(false);
    const supplier_id = Number(this.form.controls['supplier_id'].value);
    const is_note =
      this.form.controls['invoice_type'].value === 'support_adjustment_note';
    if (!supplier_id || is_note || this.isPoMode() || !this.isOpen()) return;
    this.readinessLoading.set(true);
    this.readinessRequest = this.service
      .getSupplierReadiness(supplier_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.readinessLoading.set(false);
          this.supplierMissing.set(response?.data?.missing ?? []);
        },
        error: (error: unknown) => {
          // El servidor lo vuelve a comprobar al guardar.
          this.readinessLoading.set(false);
          this.readinessError.set(
            describeApiFailure(error).message ?? 'No se pudo revisar el proveedor.',
          );
        },
      });
  }

  private loadClosedDeclarations(id: number): void {
    this.declarationsRequest?.unsubscribe();
    this.declarationsRequest = this.service
      .getClosedDeclarations(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => this.closedDeclarations.set(response?.data ?? []),
        error: () =>
          this.submitError.set(
            'No se pudo revisar si este documento ya está en una declaración cerrada.',
          ),
      });
  }

  declarationLabel(declaration: SupportClosedDeclaration): string {
    const name =
      DECLARATION_LABELS[declaration.declaration_type] ?? declaration.declaration_type;
    return `${name}: ${formatDateOnlyUTC(declaration.period_start)} a ${formatDateOnlyUTC(declaration.period_end)}`;
  }

  removeWithholding(id: number): void {
    this.withholdingIds.update((ids) => ids.filter((other) => other !== id));
  }

  // ── Llenar con IA (QUI-1548) ────────────────────────────
  /** Vuelca la propuesta al formulario. Nada se crea hasta que la persona lo pida. */
  onScanned(outcome: SupportDocumentScanOutcome): void {
    const { result } = outcome;
    this.attachScannedFile(outcome);
    if (!result.readable) return;
    const { vendor, document, account, lines } = result;
    this.filledWithAi.set(true);
    this.submitError.set(null);

    const existing = vendor.existing_supplier;
    const controls = this.form.controls;
    if (existing) {
      this.newVendor.set(null);
      this.offerSupplier(existing.id, existing.name, vendor.document_number);
      controls['supplier_id'].setValue(existing.id);
    } else if (vendor.name || vendor.document_number) {
      // El que estaba elegido no es el del documento.
      controls['supplier_id'].setValue(null);
      this.newVendor.set(vendor);
    }

    this.form.patchValue({
      // Sin fecha legible se pide: la de hoy no es un dato del documento.
      issue_date: document.issue_date ?? '',
      payment_form: document.payment_form ?? PAYMENT_FORM_CASH,
      due_date: document.due_date ?? '',
      expense_account_code: account?.code ?? '',
      notes: document.reference ? `Soporte del proveedor: ${document.reference}` : '',
    });
    this.itemsArray.clear();
    for (const line of lines) {
      const group = this.buildItemGroup({
        description: line.description ?? '',
        quantity: line.quantity,
      });
      group.patchValue({ unit_price: line.unit_price, tax_rate: line.tax_rate });
      this.itemsArray.push(group);
    }
  }

  private attachScannedFile(outcome: SupportDocumentScanOutcome): void {
    const { files } = outcome;
    const attachable = pickSupportFile(files, (file) => !supportAttachmentProblem(file));
    const notice = unsavedFilesNotice(outcome, attachable);
    if (notice) this.toast.warning(notice);
    if (attachable) {
      this.scannedFile.set(attachable);
      this.file.set(attachable);
      return;
    }
    // Otra lectura: el archivo de la anterior ya no es el soporte.
    if (this.scannedFile()) this.removeScannedFile();
    if (files.length > 0) {
      this.toast.warning(
        'Leímos el archivo, pero ese formato no se puede adjuntar. Adjunta un PDF, JPG o PNG.',
      );
    }
  }

  removeScannedFile(): void {
    this.scannedFile.set(null);
    this.file.set(null);
  }

  /** La lista trae hasta 200: el elegido puede no estar. */
  private offerSupplier(id: number, name: string, tax_id?: string | null): void {
    this.supplierOptions.update((options) =>
      options.some((option) => option.value === id)
        ? options
        : [...options, { value: id, label: tax_id ? `${name} (${tax_id})` : name }],
    );
  }

  /** Ficha nueva, con lo que la IA leyó si lo hay. */
  createVendor(): void {
    if (this.submitting()) return;
    const vendor = this.newVendor();
    this.supplierForModal.set(null);
    this.supplierPrefill.set(
      vendor && {
        code: vendor.document_number ? `PROV-${vendor.document_number}` : '',
        name: vendor.name ?? '',
        email: vendor.email ?? '',
        phone: vendor.phone ?? '',
        tax_id: vendor.document_number ?? '',
        document_type: vendor.document_type,
        verification_digit: vendor.verification_digit,
        person_type: vendor.person_type ?? '',
        addresses:
          vendor.address || vendor.city_name
            ? {
                address_line1: vendor.address ?? '',
                city: vendor.city_name ?? '',
                state_province: vendor.department_name,
                country_code: 'CO',
                municipality_code: vendor.municipality_code,
              }
            : null,
      },
    );
    this.supplierModalOpen.set(true);
  }

  private createSupplier(data: CreateSupplierDto): void {
    this.supplierSaving.set(true);
    this.suppliersService
      .createSupplier(data)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data: supplier }) => {
          this.supplierSaving.set(false);
          this.closeSupplierModal();
          if (!supplier) return;
          this.newVendor.set(null);
          this.offerSupplier(supplier.id, supplier.name, supplier.tax_id);
          this.form.controls['supplier_id'].setValue(supplier.id);
          this.toast.success('Proveedor creado correctamente');
        },
        error: (error: unknown) => {
          this.supplierSaving.set(false);
          this.toast.error(
            describeApiFailure(error).message ?? 'No se pudo crear el proveedor.',
          );
        },
      });
  }

  onFile(file: File): void {
    const problem = supportAttachmentProblem(file);
    this.file.set(problem ? null : file);
    if (problem) this.toast.error(problem);
  }

  // ── Modo OC (QUI-684) ───────────────────────────────────
  private newRequestId(): string {
    return typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  private enablePoValidators(): void {
    const ctrl = this.form.controls['payment_form'];
    ctrl.setValidators([Validators.required]);
    ctrl.updateValueAndValidity({ emitEvent: false });
  }

  /**
   * Consulta el borrador de la OC. `prefill` solo en la apertura: al re-consultar
   * tras completar el proveedor se actualizan faltantes y proveedor, nunca lo que
   * el usuario ya editó en ítems, fechas o notas.
   */
  private loadDraft(poId: number, prefill: boolean): void {
    this.cancelDraftLoad();
    const generation = ++this.draftGeneration;
    this.draftLoading.set(true);
    this.draftError.set(null);
    this.draftRequest = this.service
      .getPurchaseOrderDraft(poId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          if (generation !== this.draftGeneration || !this.isOpen()) return;
          this.draftLoading.set(false);
          if (!response?.data) {
            this.draftError.set('No se pudo consultar la orden de compra.');
            return;
          }
          this.applyDraft(response.data, prefill);
        },
        error: (error: unknown) => {
          if (generation !== this.draftGeneration || !this.isOpen()) return;
          this.draftLoading.set(false);
          this.draftError.set(
            describeApiFailure(error).message ??
              'No se pudo consultar la orden de compra.',
          );
        },
      });
  }

  retryDraft(): void {
    const poId = this.purchaseOrderId();
    if (poId == null || this.submitting()) return;
    this.loadDraft(poId, this.itemsArray.length === 0);
  }

  private cancelDraftLoad(): void {
    this.draftGeneration++;
    this.draftRequest?.unsubscribe();
    this.draftRequest = undefined;
    this.draftLoading.set(false);
  }

  private applyDraft(data: PurchaseOrderSupportDraft, prefill: boolean): void {
    this.draft.set(data);
    this.activeDocument.set(
      data.active_document
        ? { id: data.active_document.id, invoice_number: data.active_document.invoice_number }
        : null,
    );
    this.serverMissing.set(data.missing ?? []);
    this.form.controls['supplier_id'].setValue(data.supplier?.id ?? data.draft.supplier_id);
    if (prefill) {
      const d = data.draft;
      this.itemsArray.clear();
      for (const it of d.items ?? []) {
        this.itemsArray.push(this.buildItemGroup(it));
      }
      this.form.patchValue({
        issue_date: d.issue_date,
        due_date: d.due_date ?? '',
        payment_form: d.payment_form,
        notes: d.notes ?? '',
      });
    }
    this.markReviewFields();
    this.formTick.update((n) => n + 1);
  }

  /** Marca en el form los campos que el backend reportó como faltantes (`target: review`). */
  private markReviewFields(): void {
    for (const m of this.serverMissing()) {
      if (m.target !== 'review') continue;
      this.reviewControl(m)?.markAsTouched();
    }
  }

  private reviewControl(m: SupportMissingField) {
    const match = /^items\[(\d+)\]\.(\w+)$/.exec(m.field);
    if (match) return this.itemsArray.at(Number(match[1]))?.get(match[2]) ?? null;
    return this.form.get(m.field);
  }

  /** `true` mientras el dato que el backend echó de menos siga sin corregirse en el form. */
  private reviewStillMissing(m: SupportMissingField): boolean {
    switch (m.code) {
      case 'ITEMS_REQUIRED':
        return this.itemsArray.length === 0;
      case 'ITEM_DESCRIPTION_REQUIRED':
        return !String(this.reviewControl(m)?.value ?? '').trim();
      case 'ITEM_QUANTITY_REQUIRED':
      case 'ITEM_UNIT_PRICE_REQUIRED':
        return !(Number(this.reviewControl(m)?.value) > 0);
      case 'ISSUE_DATE_REQUIRED':
        return !this.form.controls['issue_date'].value;
      case 'PAYMENT_FORM_REQUIRED':
        return !this.form.controls['payment_form'].value;
      default:
        return true;
    }
  }

  completeSupplier(): void {
    const supplierId = this.isPoMode()
      ? this.draft()?.supplier?.id
      : Number(this.form.controls['supplier_id'].value) || null;
    if (supplierId == null || this.submitting()) return;
    this.suppliersService
      .getSupplierById(supplierId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.supplierForModal.set(response?.data ?? null);
          this.supplierModalOpen.set(response?.data != null);
        },
        error: (error: unknown) =>
          this.submitError.set(
            describeApiFailure(error).message ?? 'No se pudo abrir el proveedor.',
          ),
      });
  }

  closeSupplierModal(): void {
    this.supplierModalOpen.set(false);
    this.supplierForModal.set(null);
    this.supplierPrefill.set(null);
  }

  onSaveSupplier(data: CreateSupplierDto | UpdateSupplierDto): void {
    const supplier = this.supplierForModal();
    const poId = this.purchaseOrderId();
    if (!supplier) {
      this.createSupplier(data as CreateSupplierDto);
      return;
    }
    this.supplierSaving.set(true);
    this.suppliersService
      .updateSupplier(supplier.id, data as UpdateSupplierDto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.supplierSaving.set(false);
          this.closeSupplierModal();
          this.toast.success('Proveedor actualizado correctamente');
          if (poId != null) this.loadDraft(poId, false);
          else this.loadReadiness();
        },
        error: (error: unknown) => {
          this.supplierSaving.set(false);
          this.toast.error(
            describeApiFailure(error).message ?? 'Error al actualizar proveedor',
          );
        },
      });
  }

  /** Cierra el modal y deja que el padre navegue al documento vigente. */
  readonly viewDocument = output<number>();

  viewActiveDocument(id: number): void {
    this.viewDocument.emit(id);
    this.onClose();
  }

  private submitFromPurchaseOrder(): void {
    const poId = this.purchaseOrderId();
    if (poId == null || this.submitDisabled()) {
      this.form.markAllAsTouched();
      return;
    }
    this.submitting.set(true);
    this.submitError.set(null);

    const raw = this.form.getRawValue();
    this.service
      .createFromPurchaseOrder(poId, {
        issue_date: raw.issue_date,
        due_date: raw.due_date || undefined,
        payment_form: raw.payment_form,
        ...(this.choosingWithholdings()
          ? { withholding_concept_ids: this.withholdingIds() }
          : {}),
        notes: raw.notes || undefined,
        items: (raw.items as Record<string, unknown>[]).map((it) =>
          this.toPurchaseOrderItem(it),
        ),
        client_request_id: this.clientRequestId ?? undefined,
        emit_immediately: true,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.submitting.set(false);
          if (response?.success && response.data) {
            const emission = (response.data as unknown as { emission?: SupportDocumentEmissionOutcome })
              .emission;
            this.created.emit(response.data);
            if (emission) {
              this.emissionResult.set(emission);
            } else {
              this.onClose();
            }
          } else {
            this.submitError.set(
              response?.message ?? 'No se pudo generar el documento soporte.',
            );
          }
        },
        error: (err: unknown) => {
          this.submitting.set(false);
          this.handlePoError(err);
        },
      });
  }

  private handlePoError(err: unknown): void {
    const failure = describeApiFailure(err);
    const details = (failure.details ?? {}) as {
      missing?: SupportMissingField[];
      active_document?: { id: number; invoice_number: string };
    };
    if (failure.errorCode === 'INVOICING_SUPPORT_PO_001' && Array.isArray(details.missing)) {
      this.serverMissing.set(details.missing);
      this.markReviewFields();
      this.formTick.update((n) => n + 1);
      this.submitError.set(
        'A la orden le faltan datos para emitir el documento soporte. Revisa la lista y complétalos.',
      );
      return;
    }
    if (failure.errorCode === 'INVOICING_SUPPORT_PO_002') {
      const active = details.active_document;
      if (active) {
        this.activeDocument.set({ id: active.id, invoice_number: active.invoice_number });
        this.submitError.set(
          `Esta orden ya tiene el documento soporte N° ${active.invoice_number} vigente.`,
        );
      } else {
        this.submitError.set('Esta orden ya tiene un documento soporte vigente.');
      }
      return;
    }
    this.submitError.set(failure.message ?? 'No se pudo generar el documento soporte.');
  }

  /**
   * El `message` del backend es de DESARROLLADOR y no se muestra nunca; sobre un
   * `HttpErrorResponse` ademas devuelve "Http failure response for …: 400 Bad
   * Request", que no le dice nada a nadie. El texto visible sale del
   * `error_code` (`ERROR_MESSAGES`), igual que en el resto del modulo.
   */
  private extractError(err: unknown): string {
    return (
      describeApiFailure(err).message ??
      'No se pudo crear el documento soporte.'
    );
  }

  private reset(): void {
    // Con un original a corregir, el form abre como nota de ajuste: el cambio
    // de `invoice_type` (primer control) activa la validación del original.
    const original = this.adjustmentOf();
    this.form.reset({
      invoice_type: original ? 'support_adjustment_note' : 'support_document',
      supplier_id: original?.supplier_id ?? this.initialSupplierId() ?? null,
      related_invoice_id: original?.id ?? null,
      issue_date: toLocalDateString(),
      due_date: '',
      payment_form: this.isPoMode() ? null : PAYMENT_FORM_CASH,
      payment_means_code: '10',
      expense_account_code: '',
      withholding_mode: 'auto',
      withholding_pick: null,
      notes: '',
    });
    this.optionsRequest?.unsubscribe();
    this.readinessRequest?.unsubscribe();
    this.declarationsRequest?.unsubscribe();
    this.originalRequest?.unsubscribe();
    this.originalTaxes.set([]);
    this.formOptions.set(null);
    this.supplierMissing.set([]);
    this.readinessLoading.set(false);
    this.readinessError.set(null);
    this.closedDeclarations.set([]);
    this.file.set(null);
    this.scannedFile.set(null);
    this.filledWithAi.set(false);
    this.newVendor.set(null);
    this.withholdingIds.set([]);
    this.itemsArray.clear();
    this.draft.set(null);
    this.draftError.set(null);
    this.activeDocument.set(null);
    this.serverMissing.set([]);
    this.emissionResult.set(null);
    this.closeSupplierModal();
    this.clientRequestId = null;
    this.form.controls['payment_form'].clearValidators();
    this.form.controls['payment_form'].updateValueAndValidity({ emitEvent: false });
    this.submitError.set(null);
    this.supplierTouchedByUser.set(false);
    this.supplierOptions.set([]);
    this.suppliersError.set(null);
  }

  onClose(): void {
    if (this.submitting()) return;
    this.isOpen.set(false);
  }

  get isOpenModel(): typeof this.isOpen {
    return this.isOpen;
  }
}
