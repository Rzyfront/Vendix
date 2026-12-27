import {
  Component,
  DestroyRef,
  ElementRef,
  computed,
  inject,
  input,
  output,
  effect,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { HttpErrorResponse } from '@angular/common/http';
import { Observable, of, switchMap, catchError, Subscription } from 'rxjs';

import { AiReviewAckComponent } from '../../../../../../shared/components/ai-review-ack/ai-review-ack.component';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { BadgeComponent } from '../../../../../../shared/components/badge/badge.component';
import { SpinnerComponent } from '../../../../../../shared/components/spinner/spinner.component';
import { AiJobProgressComponent } from '../../../../../../shared/components/ai-job-progress/ai-job-progress.component';
import { injectAiJobProgress } from '../../../../../../shared/utils/ai-job-progress';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { StepsLineComponent } from '../../../../../../shared/components/steps-line/steps-line.component';
import {
  AiDiscardToggleComponent,
  AI_DISCARDED_ROW_CLASSES,
} from '../../../../../../shared/components/ai-discard-toggle/ai-discard-toggle.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import {
  CurrencyPipe,
  CurrencyFormatService,
} from '../../../../../../shared/pipes/currency/currency.pipe';

import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { AiScanJobError } from '../../../../../../core/utils/ai-job-error';
import {
  PartialDeliveryEditorComponent,
  PartialDeliveryValue,
} from '../partial-delivery-editor/partial-delivery-editor.component';
import { CARD_TERMINAL_DUE_LABEL, cardTerminalDue } from '../../utils/card-terminal-due.util';
import { PlanillasRutasService } from '../../services/planillas-rutas.service';
import {
  ConfirmRouteSheetDto,
  ConfirmRouteSheetResult,
  ConfirmRouteSheetStopDto,
  DispatchNoteItemSummary,
  DispatchRoute,
  RouteSheetMatchResult,
  RouteSheetMatchedStop,
  RouteSheetScanResult,
  RouteSheetStopOutcome,
} from '../../interfaces/planilla.interface';

/** Stop statuses that are already settled/terminal and cannot be re-settled. */
const TERMINAL_STOP_STATUSES = ['delivered', 'partial', 'rejected', 'released'];

/**
 * Editable per-stop review row. Built from each `RouteSheetMatchedStop`:
 * the human confirms `delivered` / `collected_amount` / `payment_method` /
 * `notes` before anything is persisted ("proponer y revisar").
 */
interface EditableStopDecision {
  /** Resolved real stop id; null rows cannot be confirmed (skipped). */
  stop_id: number | null;
  stop_sequence: number | null;
  remision_number: string | null;
  match_method: RouteSheetMatchedStop['match_method'];
  /** Net amount expected for this stop (from `current.grand_total`). */
  net_total: number;
  current_collected: number;
  /**
   * Current persisted status of the resolved stop (from `current.status`).
   * When this is terminal (delivered/partial/rejected/released) the row is
   * already settled: it is excluded from the confirm payload and rendered as
   * "ya liquidada (conciliada)" instead of being editable.
   */
  current_status: string | null;
  already_settled: boolean;
  /**
   * The order is already paid (DERIVED by the backend). A prepaid stop is
   * never collected: the collection fields are hidden and 0 is sent.
   */
  is_prepaid: boolean;
  /**
   * What is really owed on the stop (0 when prepaid), before the other rows of
   * the same order: read it with `pendingFor`.
   */
  pending_amount: number;
  /** Order of the remisión and its balance, shared by all its rows. */
  order_id: number | null;
  order_balance: number | null;
  /** «Por cobrar con datáfono» (0 when it does not apply). */
  card_due_amount: number;
  // Editable fields
  /**
   * Delivery outcome, independent from the collection. `pending` rows are not
   * sent (the stop stays as it is). Rejecting / releasing needs a `reason`.
   */
  outcome: RouteSheetStopOutcome;
  /** Latest value of the partial-delivery editor (only for `partial`). */
  partial: PartialDeliveryValue | null;
  reason: string;
  /** Collected amount: what the AI read (or 0). Never assumed to be the total. */
  collected_amount: number;
  payment_method: string;
  notes: string;
  /**
   * Optional fiscal-withholding breakdown for withholding-agent customers. The
   * scan/match response does NOT surface `customer.is_withholding_agent` per
   * stop, so the operator opts in via a "registrar retención" toggle. When set,
   * the sum is sent as `withholding_breakdown` in the confirm payload and is
   * counted toward covering the total (cash + withholding = total, NO partial).
   */
  withholding_enabled: boolean;
  retefuente: number;
  reteiva: number;
  reteica: number;
}

@Component({
  selector: 'app-route-sheet-scanner-modal',
  standalone: true,
  imports: [
    FormsModule,
    ModalComponent,
    ButtonComponent,
    BadgeComponent,
    SpinnerComponent,
    AiJobProgressComponent,
    IconComponent,
    InputComponent,
    StepsLineComponent,
    CurrencyPipe,
    AiReviewAckComponent,
    AiDiscardToggleComponent,
    PartialDeliveryEditorComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="onOpenChange($event)"
      (cancel)="onCancel()"
      size="xl"
      title="Cargar hoja de ruta escaneada"
      subtitle="Escanea la hoja de ruta física para liquidarla"
    >
      <!-- Steps indicator -->
      <div class="mb-6">
        <app-steps-line
          [steps]="wizardSteps"
          [currentStep]="currentStep() - 1"
          size="sm"
        ></app-steps-line>
      </div>

      <!-- Hidden file inputs -->
      <input
        #fileInput
        type="file"
        class="hidden"
        accept="image/jpeg,image/png,image/webp,application/pdf"
        (change)="onFileSelected($event)"
      />
      <input
        #cameraInput
        type="file"
        class="hidden"
        accept="image/jpeg,image/png,image/webp"
        capture="environment"
        (change)="onFileSelected($event)"
      />

      <!-- Step 1: Upload -->
      @if (currentStep() === 1) {
        <div class="space-y-4">
          <!-- Camera button for mobile -->
          <div class="sm:hidden">
            <button
              type="button"
              (click)="triggerCamera()"
              class="w-full flex items-center justify-center gap-3 p-4 bg-primary-600 text-white rounded-xl shadow-md active:scale-[0.98] transition-transform"
            >
              <app-icon name="camera" [size]="24"></app-icon>
              <span class="text-base font-semibold">Tomar Foto</span>
            </button>
          </div>

          <!-- Dropzone -->
          <div
            (click)="triggerFileInput()"
            (dragover)="onDragOver($event)"
            (dragleave)="onDragLeave($event)"
            (drop)="onDrop($event)"
            class="group relative border-2 border-dashed rounded-xl p-8 flex flex-col items-center justify-center cursor-pointer transition-all min-h-[200px]"
            [class.border-primary-600]="isDragging()"
            [class.border-border]="!isDragging() && !selectedFile()"
            [class.hover:border-primary-400]="!isDragging()"
            [class.hover:bg-muted/30]="!isDragging()"
            [class.border-emerald-500]="selectedFile() && !isProcessingFile()"
            [class.bg-emerald-50]="selectedFile() && !isProcessingFile()"
          >
            @if (filePreviewUrl() || selectedFile()) {
              <div class="flex flex-col items-center gap-3 w-full">
                @if (isProcessingFile()) {
                  <app-spinner size="md" text="Cargando archivo..."></app-spinner>
                } @else if (isImageFile()) {
                  <img
                    [src]="filePreviewUrl()"
                    alt="Vista previa"
                    class="max-h-40 rounded-lg border border-border object-contain"
                  />
                } @else {
                  <div class="p-4 bg-primary-50 rounded-lg">
                    <app-icon name="file-text" [size]="48" class="text-primary-600"></app-icon>
                  </div>
                }
                <p class="text-sm font-medium text-text-primary">
                  {{ selectedFile()?.name }}
                </p>
                @if (selectedFile()?.size) {
                  <p class="text-xs text-text-secondary">
                    {{ formatFileSize(selectedFile()!.size) }}
                  </p>
                }
                @if (!isProcessingFile()) {
                  <div class="flex items-center gap-2 text-emerald-600">
                    <app-icon name="check-circle" [size]="16"></app-icon>
                    <span class="text-xs font-medium">Archivo listo</span>
                  </div>
                }
                <button
                  type="button"
                  class="text-xs text-primary-600 hover:underline font-medium"
                  (click)="removeFile(); $event.stopPropagation()"
                >
                  Cambiar archivo
                </button>
              </div>
            } @else {
              <div class="p-3 bg-primary-50 rounded-full mb-3 group-hover:scale-110 transition-transform">
                <app-icon name="scan-line" [size]="32" class="text-primary-600"></app-icon>
              </div>
              <p class="text-sm font-semibold text-text-primary mb-1">
                Arrastra tu hoja de ruta aquí
              </p>
              <p class="text-xs text-text-secondary">
                JPG, PNG, WebP o PDF - Máx 10MB
              </p>
            }
          </div>

          @if (fileError()) {
            <p class="text-sm text-red-600">{{ fileError() }}</p>
          }
        </div>
      }

      <!-- Step 2: Processing -->
      @if (currentStep() === 2) {
        <div class="flex flex-col lg:flex-row gap-6 min-h-[300px]">
          @if (filePreviewUrl() && isImageFile()) {
            <div class="lg:w-1/3 flex-shrink-0">
              <img
                [src]="filePreviewUrl()"
                alt="Hoja de ruta"
                class="w-full max-h-64 lg:max-h-80 object-contain rounded-lg border border-border"
              />
            </div>
          } @else if (selectedFile()) {
            <div class="lg:w-1/3 flex-shrink-0 flex items-center justify-center p-8 bg-muted/30 rounded-lg border border-border">
              <div class="flex flex-col items-center gap-3">
                <app-icon name="file-text" [size]="64" class="text-primary-600"></app-icon>
                <p class="text-sm font-medium text-text-primary text-center">
                  {{ selectedFile()!.name }}
                </p>
              </div>
            </div>
          }

          <div class="flex-1 flex flex-col items-center justify-center gap-4">
            <app-ai-job-progress
              class="w-full"
              [progress]="aiProgress"
              [showRetry]="!!selectedFile()"
              (retry)="startScan()"
            />
            @if (aiProgress.error()) {
              <app-button variant="outline" (clicked)="backToUpload()">
                Elegir otro archivo
              </app-button>
            }
          </div>
        </div>
      }

      <!-- Step 3: Review & Confirm -->
      @if (currentStep() === 3 && matchResult()) {
        <div class="space-y-5 max-h-[60vh] overflow-y-auto pr-1">
          @if (!selectedFile()) {
            <div class="bg-amber-50 border border-amber-200 rounded-lg p-3 flex items-center justify-between gap-3">
              <p class="text-xs text-amber-800">
                Retomamos el análisis de tu hoja. Para liquidar, adjunta de nuevo el archivo.
              </p>
              <app-button variant="outline" size="sm" (clicked)="triggerFileInput()">
                Adjuntar hoja
              </app-button>
            </div>
          }

          <!-- Confidence summary -->
          <div class="bg-muted/30 rounded-lg p-4 border border-border flex items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <app-icon name="scan-line" [size]="18" class="text-primary-600"></app-icon>
              <span class="text-sm font-semibold text-text-primary">
                Confianza del escaneo
              </span>
            </div>
            <app-badge [variant]="confidenceVariant(matchResult()!.confidence)" size="sm">
              {{ matchResult()!.confidence }}%
            </app-badge>
          </div>

          <!-- ia-cargas F5a: avisos de la lectura (páginas que no se leyeron) -->
          @if (scanResult()?.warnings?.length) {
            <div class="bg-amber-50 border border-amber-200 rounded-lg p-3">
              <p class="text-xs font-semibold text-amber-800 mb-1">Lectura del documento</p>
              @for (warn of scanResult()!.warnings!; track warn) {
                <p class="text-xs text-amber-700">{{ warn }}</p>
              }
            </div>
          }

          <!-- Warnings -->
          @if (matchResult()!.warnings.length > 0) {
            <div class="bg-amber-50 border border-amber-200 rounded-lg p-3">
              <p class="text-xs font-semibold text-amber-800 mb-1">Advertencias</p>
              @for (warn of matchResult()!.warnings; track warn) {
                <p class="text-xs text-amber-700">{{ warn }}</p>
              }
            </div>
          }

          <!-- Stops review -->
          <div>
            <h4 class="text-sm font-semibold text-text-primary mb-3">
              Paradas ({{ confirmableCount() }} de {{ editableStops().length }} liquidables)
              @if (alreadySettledCount() > 0) {
                <span class="text-xs font-normal text-text-secondary">
                  · {{ alreadySettledCount() }} ya liquidada(s) (conciliada)
                </span>
              }
            </h4>

            <div class="space-y-3">
              @for (stop of editableStops(); track $index; let i = $index) {
                <!-- QUI-644: parada descartada = no viaja en la liquidación. -->
                <div
                  class="rounded-lg border p-3 space-y-3"
                  [class]="isDiscarded(i) ? discardedRowClasses : ''"
                  [class.border-border]="stop.stop_id !== null && !stop.already_settled"
                  [class.bg-surface]="stop.stop_id !== null && !stop.already_settled"
                  [class.border-red-200]="stop.stop_id === null"
                  [class.bg-red-50]="stop.stop_id === null"
                  [class.border-emerald-200]="stop.already_settled"
                  [class.bg-emerald-50]="stop.already_settled"
                >
                  <!-- Header row -->
                  <div class="flex items-start justify-between gap-2 flex-wrap">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="text-xs font-mono bg-muted px-2 py-0.5 rounded">
                        #{{ stop.stop_sequence ?? stop.remision_number ?? '?' }}
                      </span>
                      @if (stop.remision_number) {
                        <span class="font-mono text-sm">{{ stop.remision_number }}</span>
                      }
                      <app-badge [variant]="matchMethodVariant(stop.match_method)" size="xsm">
                        {{ matchMethodLabel(stop.match_method) }}
                      </app-badge>
                      @if (stop.already_settled) {
                        <app-badge variant="success" size="xsm">
                          Ya liquidada (conciliada)
                        </app-badge>
                      }
                    </div>
                    <div class="flex items-center gap-2">
                      @if (stop.net_total > 0) {
                        <span class="text-sm font-semibold text-text-primary">
                          {{ stop.net_total | currency }}
                        </span>
                      }
                      <app-ai-discard-toggle
                        [discarded]="isDiscarded(i)"
                        [label]="stop.remision_number || 'la parada'"
                        size="sm"
                        (toggled)="toggleDiscard(i)"
                      ></app-ai-discard-toggle>
                    </div>
                  </div>

                  @if (isDuplicatedRow(i)) {
                    <p class="text-xs text-red-700 font-medium">
                      Otra fila apunta a esta misma parada. Descarta una de las dos:
                      cada parada se liquida una sola vez.
                    </p>
                  }

                  @if (stop.stop_id === null) {
                    <p class="text-xs text-red-700">
                      No se pudo emparejar esta fila con una parada real; se omitirá.
                    </p>
                  } @else if (stop.already_settled) {
                    <p class="text-xs text-emerald-700">
                      Esta parada ya está
                      <strong>{{ settledStatusLabel(stop.current_status) }}</strong
                      >; se conciliará automáticamente y no se volverá a liquidar.
                    </p>
                  } @else {
                    <!-- Editable fields: ENTREGA (resultado) separada del COBRO -->
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label class="block text-xs font-medium text-text-secondary mb-1">
                          Resultado de la entrega
                        </label>
                        <select
                          class="w-full px-2 py-2 text-sm border border-border rounded-md bg-surface text-text-primary focus:ring-1 focus:ring-primary-600 focus:border-primary-600"
                          [value]="stop.outcome"
                          (change)="updateOutcome(i, $event)"
                          [attr.data-testid]="'outcome_' + i"
                        >
                          @for (o of outcomeOptions; track o.value) {
                            <option [value]="o.value" [selected]="o.value === stop.outcome">{{ o.label }}</option>
                          }
                        </select>
                      </div>

                      @if (needsReason(stop)) {
                        <app-input
                          [label]="stop.outcome === 'rejected' ? 'Motivo del rechazo' : 'Motivo de la liberación'"
                          [ngModel]="stop.reason"
                          (ngModelChange)="updateReason(i, $event)"
                          [name]="'reason_' + i"
                          placeholder="Obligatorio"
                        ></app-input>
                      }
                    </div>

                    @if (stop.outcome === 'partial') {
                      @if (itemsFor(stop).length > 0) {
                        <app-partial-delivery-editor
                          [items]="itemsFor(stop)"
                          [pendingAmount]="pendingFor(stop)"
                          [isPrepaid]="owesNothing(stop)"
                          [cardDue]="stop.card_due_amount"
                          [isCredit]="isCreditStop(stop)"
                          (valueChange)="updatePartial(i, $event)"
                        ></app-partial-delivery-editor>
                      } @else {
                        <p class="text-xs text-red-700">
                          No se encontraron los ítems de la remisión de esta parada:
                          liquídala desde el detalle de la planilla.
                        </p>
                      }
                    }

                    @if (missingReason(stop)) {
                      <p class="text-xs text-red-700">
                        Indica el motivo para {{ stop.outcome === 'rejected' ? 'rechazar' : 'liberar' }} la parada.
                      </p>
                    }

                    @if (stop.outcome === 'pending') {
                      <p class="text-xs text-text-secondary">
                        Quedará pendiente: no se liquida con esta planilla.
                      </p>
                    }
                  }

                  @if (stop.card_due_amount > 0 && !stop.already_settled && (stop.outcome === 'delivered' || stop.outcome === 'partial')) {
                    <div class="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                      <strong>{{ cardDueLabel }}: {{ stop.card_due_amount | currency }}.</strong>
                      El cobro se registra con «Registrar pago» en la orden, no en la ruta.
                    </div>
                  }

                  @if (receivesGoods(stop) && !stop.is_prepaid) {
                    @if (owesNothing(stop)) {
                      <div class="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
                        <strong>Pagada.</strong> Esta orden ya está pagada: no hay nada que
                        cobrar, solo se confirma la entrega.
                      </div>
                    } @else {
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <!-- Collected amount (currency input): lo que leyó la IA o 0 -->
                      <app-input
                        label="Cobrado"
                        [currency]="true"
                        [ngModel]="stop.collected_amount"
                        (ngModelChange)="updateCollected(i, $event)"
                        [name]="'collected_' + i"
                      ></app-input>
                      <div class="flex items-end pb-2 text-xs text-text-secondary">
                        A cobrar: {{ owedFor(stop) | currency }}
                      </div>
                    </div>

                    @if (isUndercollected(stop)) {
                      <p class="text-xs text-red-700">
                        Lo cobrado + retención debe ser igual a lo que se debe
                        ({{ owedFor(stop) | currency }}). No se permiten pagos
                        parciales: confirma el cobro completo o cambia el resultado.
                      </p>
                    }

                    <!-- Withholding capture (cliente agente retenedor) -->
                    <label class="flex items-center gap-2 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        [checked]="stop.withholding_enabled"
                        (change)="updateWithholdingEnabled(i, $event)"
                        class="h-4 w-4 rounded border-border text-primary-600 focus:ring-primary-600"
                      />
                      <span class="text-sm text-text-primary"
                        >Cliente agente retenedor (registrar retención)</span
                      >
                    </label>

                    @if (stop.withholding_enabled) {
                      <div class="rounded-md border border-amber-200 bg-amber-50 p-2 space-y-2">
                        <p class="text-xs text-amber-900">
                          El cliente paga el neto en efectivo + certificado de
                          retención. La suma se descuenta del total a cobrar.
                        </p>
                        <div class="grid grid-cols-3 gap-2">
                          <app-input
                            label="Retefuente"
                            [currency]="true"
                            [ngModel]="stop.retefuente"
                            (ngModelChange)="updateWithholdingField(i, 'retefuente', $event)"
                            [name]="'retefuente_' + i"
                          ></app-input>
                          <app-input
                            label="Reteiva"
                            [currency]="true"
                            [ngModel]="stop.reteiva"
                            (ngModelChange)="updateWithholdingField(i, 'reteiva', $event)"
                            [name]="'reteiva_' + i"
                          ></app-input>
                          <app-input
                            label="Reteica"
                            [currency]="true"
                            [ngModel]="stop.reteica"
                            (ngModelChange)="updateWithholdingField(i, 'reteica', $event)"
                            [name]="'reteica_' + i"
                          ></app-input>
                        </div>
                      </div>
                    }

                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <!-- Payment method selector -->
                      <div>
                        <label class="block text-xs font-medium text-text-secondary mb-1">
                          Método de pago
                        </label>
                        <select
                          class="w-full px-2 py-2 text-sm border border-border rounded-md bg-surface text-text-primary focus:ring-1 focus:ring-primary-600 focus:border-primary-600"
                          [value]="stop.payment_method"
                          (change)="updatePaymentMethod(i, $event)"
                        >
                          @for (pm of paymentMethods; track pm.value) {
                            <option [value]="pm.value">{{ pm.label }}</option>
                          }
                        </select>
                      </div>
                    </div>
                    }
                  }

                  @if (stop.stop_id !== null && !stop.already_settled) {
                    <!-- Notes -->
                    <app-input
                      label="Notas"
                      [ngModel]="stop.notes"
                      (ngModelChange)="updateNotes(i, $event)"
                      [name]="'notes_' + i"
                      placeholder="Opcional"
                    ></app-input>
                  }
                </div>
              }
            </div>
          </div>

          <!-- Totals -->
          <div class="bg-muted/30 rounded-lg p-4 border border-border">
            <div class="flex justify-between text-sm">
              <span class="text-text-secondary">Total a recaudar (liquidable)</span>
              <span class="text-text-primary font-medium">
                {{ totalNet() | currency }}
              </span>
            </div>
            <div class="flex justify-between text-sm mt-2">
              <span class="text-text-primary font-semibold">Total recaudado (capturado)</span>
              <span class="text-text-primary font-bold text-base text-green-600">
                {{ totalCollected() | currency }}
              </span>
            </div>
          </div>

          <!-- Verificación obligatoria de los datos precargados por la IA -->
          <app-ai-review-ack
            #ackBlock
            [(acknowledged)]="aiAck"
            [itemCount]="editableStops().length"
            entityLabel="paradas"
            [disabled]="isConfirming()"
          ></app-ai-review-ack>
        </div>
      }

      <!-- Footer Actions -->
      <div slot="footer" class="flex justify-between gap-3">
        <div>
          @if (currentStep() === 3) {
            <app-button variant="outline" (clicked)="resetWizard()">
              Escanear otra
            </app-button>
          }
        </div>
        <div class="flex gap-3">
          <app-button variant="outline" (clicked)="onCancel()">
            Cancelar
          </app-button>
          @if (currentStep() === 1) {
            <app-button
              variant="primary"
              [disabled]="!selectedFile()"
              (clicked)="startScan()"
            >
              Analizar hoja de ruta
            </app-button>
          }
          @if (currentStep() === 3) {
            <app-button
              variant="primary"
              [loading]="isConfirming()"
              [disabled]="!canConfirm() || isConfirming()"
              (clicked)="onConfirm()"
            >
              Confirmar y liquidar
            </app-button>
          }
        </div>
      </div>
    </app-modal>
  `,
})
export class RouteSheetScannerModalComponent {
  readonly cardDueLabel = CARD_TERMINAL_DUE_LABEL;
  private readonly destroyRef = inject(DestroyRef);
  private readonly service = inject(PlanillasRutasService);
  private readonly toast = inject(ToastService);
  // Formatea los montos del aviso de cobro corto con la moneda de la tienda —
  // el `CurrencyPipe` no sirve aquí porque el mensaje se arma en TS, no en la
  // plantilla.
  private readonly currencyFormat = inject(CurrencyFormatService);

  // Inputs / outputs
  readonly routeId = input.required<number>();
  readonly isOpen = input(false);
  readonly route = input<DispatchRoute | null>(null);

  readonly closed = output<void>();

  constructor() {
    // Re-attach to a scan still running for this route when the modal opens.
    effect(() => {
      if (this.isOpen()) untracked(() => this.tryResume());
    });
  }
  /**
   * Emits the fully-updated route returned by `/scan/confirm` so the parent
   * can refresh the detail without a second round-trip to `GET :id`.
   */
  readonly confirmed = output<DispatchRoute>();

  /**
   * ViewChild refs for the hidden file inputs. Using `viewChild()` (zoneless
   * signal-based) instead of `document.querySelector` keeps the scanner
   * robust to multiple instances on the same page and aligns with the
   * `vendix-zoneless-signals` CORE rule.
   */
  readonly fileInputRef = viewChild<ElementRef<HTMLInputElement>>('fileInput');
  readonly cameraInputRef = viewChild<ElementRef<HTMLInputElement>>('cameraInput');

  // Wizard state
  readonly currentStep = signal<1 | 2 | 3>(1);

  /**
   * Verificación obligatoria de los datos precargados por la IA. El botón de
   * confirmar sigue habilitado: si esto es false, `onConfirm` desvía el clic a
   * `requestAttention()` en vez de liquidar la ruta.
   */
  readonly aiAck = signal(false);

  // ===== QUI-644: descarte de paradas de la precarga =====
  /**
   * Índices de `editableStops()` que NO se liquidan. Se descarta por posición
   * porque una parada sin resolver (`stop_id === null`) no tiene id. Reinicio
   * obligatorio en `resetWizard`: el contenido proyectado en `app-modal` no se
   * destruye al cerrar (QUI-438).
   */
  readonly discardedIndexes = signal<Set<number>>(new Set());
  protected readonly discardedRowClasses = AI_DISCARDED_ROW_CLASSES;

  isDiscarded(index: number): boolean {
    return this.discardedIndexes().has(index);
  }

  toggleDiscard(index: number): void {
    const next = new Set(this.discardedIndexes());
    if (next.has(index)) {
      next.delete(index);
    } else {
      next.add(index);
    }
    this.discardedIndexes.set(next);
  }

  /** Paradas que sí se liquidan. */
  readonly keptStops = computed(() =>
    this.editableStops().filter((_, i) => !this.discardedIndexes().has(i)),
  );

  readonly keptCount = computed(() => this.keptStops().length);

  readonly allDiscarded = computed(
    () => this.editableStops().length > 0 && this.keptCount() === 0,
  );
  private readonly ackBlock = viewChild<AiReviewAckComponent>('ackBlock');
  readonly selectedFile = signal<File | null>(null);
  readonly filePreviewUrl = signal<string | null>(null);
  readonly fileError = signal<string | null>(null);
  readonly isDragging = signal(false);
  readonly isScanning = signal(false);
  /** Shared AI progress bar (QUI-1020). */
  readonly aiProgress = injectAiJobProgress({ kind: 'route_sheet' });
  private scanSub: Subscription | null = null;
  readonly isProcessingFile = signal(false);
  readonly isConfirming = signal(false);

  readonly scanResult = signal<RouteSheetScanResult | null>(null);
  readonly matchResult = signal<RouteSheetMatchResult | null>(null);
  readonly editableStops = signal<EditableStopDecision[]>([]);

  readonly isImageFile = computed(() => {
    const file = this.selectedFile();
    return file?.type?.startsWith('image/') ?? false;
  });

  /**
   * Stops that can actually be confirmed: resolved to a real stop AND not
   * already settled. Already-settled stops are reconciled by the backend and
   * must NOT be re-sent in the confirm payload.
   */
  readonly confirmableCount = computed(
    () =>
      this.editableStops().filter(
        (s) => s.stop_id !== null && !s.already_settled && s.outcome !== 'pending',
      ).length,
  );

  /** Count of rows that are already settled (shown as "conciliada"). */
  readonly alreadySettledCount = computed(
    () => this.editableStops().filter((s) => s.already_settled).length,
  );

  /** What is owed on the stops confirmed as delivered (prepaid owe nothing). */
  readonly totalNet = computed(() =>
    this.editableStops()
      .filter((s) => this.isCollectable(s))
      .reduce((sum, s) => sum + (this.owedFor(s) || 0), 0),
  );

  /** What was collected on the stops confirmed as delivered. */
  readonly totalCollected = computed(() =>
    this.editableStops()
      .filter((s) => this.isCollectable(s))
      .reduce((sum, s) => sum + (s.collected_amount || 0), 0),
  );

  /** Resolved, not yet settled and delivered (whole or in part). */
  receivesGoods(stop: EditableStopDecision): boolean {
    return (
      stop.stop_id !== null &&
      !stop.already_settled &&
      (stop.outcome === 'delivered' || stop.outcome === 'partial')
    );
  }

  /** Delivered and with something owed: the only rows with a collection. */
  isCollectable(stop: EditableStopDecision): boolean {
    return this.receivesGoods(stop) && !this.owesNothing(stop);
  }

  /**
   * What each row owes once the previous rows of the same order took their part
   * of its balance, in the order they are confirmed (same rule as the backend).
   * Without it, two remisiones of one order with an advance ask for too much.
   */
  private readonly pendingByRow = computed(() => {
    const balances = new Map<number, number>();
    const pending = new Map<EditableStopDecision, number>();
    const cents = (value: number) => Math.round((value || 0) * 100);
    for (const stop of this.keptStops()) {
      if (stop.order_id === null || stop.order_balance === null) continue;
      const balance = balances.get(stop.order_id) ?? cents(stop.order_balance);
      const owed = Math.max(Math.min(cents(stop.pending_amount), balance), 0);
      pending.set(stop, owed / 100);
      if (!this.receivesGoods(stop)) continue;
      const undelivered =
        stop.outcome === 'partial' &&
        stop.partial?.partial_collection_mode === 'delivered_only'
          ? cents(stop.partial.undelivered_amount)
          : 0;
      // The undelivered value leaves the balance; the rest is collected here.
      const collected = Math.max(owed - undelivered, 0);
      balances.set(stop.order_id, Math.max(balance - undelivered - collected, 0));
    }
    return pending;
  });

  pendingFor(stop: EditableStopDecision): number {
    return this.pendingByRow().get(stop) ?? stop.pending_amount;
  }

  /** Paid before the route, or by the previous rows of the same order. */
  owesNothing(stop: EditableStopDecision): boolean {
    return stop.is_prepaid || (stop.pending_amount > 0 && this.pendingFor(stop) <= 0);
  }

  /** What the row must collect: the editor's amount for a partial delivery. */
  owedFor(stop: EditableStopDecision): number {
    return stop.outcome === 'partial' && stop.partial
      ? stop.partial.expected_amount
      : this.pendingFor(stop);
  }

  /** Dispatch-note lines of the stop (from the route the modal received). */
  /** Credit sale (order payment_form '2'): a partial collects the whole order. */
  isCreditStop(stop: EditableStopDecision): boolean {
    const found = this.route()?.stops?.find((st) => st.id === stop.stop_id);
    return found?.dispatch_note?.order?.payment_form === '2';
  }

  itemsFor(stop: EditableStopDecision): DispatchNoteItemSummary[] {
    const found = this.route()?.stops?.find((st) => st.id === stop.stop_id);
    return found?.dispatch_note?.dispatch_note_items ?? [];
  }

  /** A kept partial row whose editor is missing or invalid. */
  readonly hasInvalidPartial = computed(() =>
    this.keptStops().some(
      (s) =>
        s.stop_id !== null &&
        !s.already_settled &&
        s.outcome === 'partial' &&
        !s.partial?.valid,
    ),
  );

  /** Rejecting or releasing a stop needs a reason (same history as the manual flow). */
  needsReason(stop: EditableStopDecision): boolean {
    return stop.outcome === 'rejected' || stop.outcome === 'released';
  }

  missingReason(stop: EditableStopDecision): boolean {
    return this.needsReason(stop) && !stop.reason.trim();
  }

  /** Sum of the per-row withholding breakdown (0 unless capture is enabled). */
  private rowWithholding(stop: EditableStopDecision): number {
    if (!stop.withholding_enabled) return 0;
    return (
      (stop.retefuente || 0) + (stop.reteiva || 0) + (stop.reteica || 0)
    );
  }

  /**
   * True when at least one editable (non-settled) row is marked delivered but
   * cash + withholding does not cover the net total. Blocks confirm to keep
   * the "pago total o no pago" rule (no partial payments). For a withholding
   * agent the customer pays cash + withholding certificate = total.
   */
  readonly hasUndercollectedDelivery = computed(() =>
    this.keptStops().some((s) => this.isUndercollected(s)),
  );

  /** Per-row helper: a delivered (not prepaid) row whose cash + withholding is below what is owed. */
  isUndercollected(stop: EditableStopDecision): boolean {
    if (!this.isCollectable(stop)) return false;
    const owed = this.owedFor(stop) || 0;
    const paid = (stop.collected_amount || 0) + this.rowWithholding(stop);
    // A partial delivery must match exactly (like the backend); a full one only
    // flags the shortfall (the backend rejects an excess).
    if (stop.outcome === 'partial') {
      return Math.round(paid * 100) !== Math.round(owed * 100);
    }
    return owed > 0 && paid < owed;
  }

  /** A kept row marked rejected/released without a reason. */
  readonly hasMissingReason = computed(() =>
    this.keptStops().some(
      (s) => s.stop_id !== null && !s.already_settled && this.missingReason(s),
    ),
  );

  /**
   * Stop ids that more than one KEPT row would settle (the AI read the same
   * remisión twice, or two rows fell back to the same sequence). Sending both
   * would settle the stop twice: the operator must discard one row.
   */
  readonly duplicatedStopIds = computed(() => {
    const seen = new Set<number>();
    const dup = new Set<number>();
    for (const s of this.keptStops()) {
      if (s.stop_id === null || s.already_settled || s.outcome === 'pending') continue;
      if (seen.has(s.stop_id)) dup.add(s.stop_id);
      seen.add(s.stop_id);
    }
    return dup;
  });

  /** Same exclusions as the send validation: pending or settled rows are not sent, so they never warn. */
  isDuplicatedRow(index: number): boolean {
    const stop = this.editableStops()[index];
    return (
      !!stop &&
      stop.stop_id !== null &&
      !stop.already_settled &&
      stop.outcome !== 'pending' &&
      !this.isDiscarded(index) &&
      this.duplicatedStopIds().has(stop.stop_id)
    );
  }

  /** Confirm enabled only when there is something to settle, no under-collection, every reason and no repeated stop. */
  readonly canConfirm = computed(
    () =>
      this.confirmableCount() > 0 &&
      !this.hasInvalidPartial() &&
      !this.hasUndercollectedDelivery() &&
      !this.hasMissingReason() &&
      this.duplicatedStopIds().size === 0,
  );

  readonly wizardSteps = [
    { label: 'Subir' },
    { label: 'Analizar' },
    { label: 'Revisar' },
  ];

  /** Delivery outcome per stop: the same states as the manual settle / release. */
  readonly outcomeOptions: ReadonlyArray<{ value: RouteSheetStopOutcome; label: string }> = [
    { value: 'delivered', label: 'Entregada' },
    { value: 'partial', label: 'Entrega parcial' },
    { value: 'rejected', label: 'Rechazada' },
    { value: 'released', label: 'Liberada (reasignar)' },
    { value: 'pending', label: 'Pendiente (no liquidar)' },
  ];

  readonly paymentMethods: ReadonlyArray<{ value: string; label: string }> = [
    { value: 'cash', label: 'Efectivo' },
    { value: 'transfer', label: 'Transferencia' },
    { value: 'card', label: 'Tarjeta' },
  ];

  private readonly MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

  // ============================================================
  // File handling
  // ============================================================

  triggerFileInput(): void {
    this.fileInputRef()?.nativeElement.click();
  }

  triggerCamera(): void {
    this.cameraInputRef()?.nativeElement.click();
  }

  onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input?.files?.[0];
    if (file) this.handleFile(file);
    if (input) input.value = '';
  }

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(true);
  }

  onDragLeave(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(false);
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.isDragging.set(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) this.handleFile(file);
  }

  private handleFile(file: File): void {
    this.fileError.set(null);

    const validTypes = [
      'image/jpeg',
      'image/png',
      'image/webp',
      'application/pdf',
    ];
    if (!validTypes.includes(file.type)) {
      this.fileError.set('Formato no soportado. Usa JPG, PNG, WebP o PDF.');
      return;
    }
    if (file.size > this.MAX_FILE_SIZE) {
      this.fileError.set('El archivo excede el límite de 10MB.');
      return;
    }

    this.selectedFile.set(file);

    if (file.type.startsWith('image/')) {
      this.isProcessingFile.set(true);
      const reader = new FileReader();
      reader.onload = () => {
        this.filePreviewUrl.set(reader.result as string);
        this.isProcessingFile.set(false);
      };
      reader.onerror = () => this.isProcessingFile.set(false);
      reader.readAsDataURL(file);
    } else {
      this.filePreviewUrl.set(null);
      this.isProcessingFile.set(false);
    }
  }

  removeFile(): void {
    this.selectedFile.set(null);
    this.filePreviewUrl.set(null);
    this.fileError.set(null);
    this.isProcessingFile.set(false);
  }

  formatFileSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  }

  // ============================================================
  // Scanning (scan → match)
  // ============================================================

  private resumeKey(): string {
    return `route_sheet:${this.routeId()}`;
  }

  startScan(): void {
    const file = this.selectedFile();
    if (!file) return;

    this.currentStep.set(2);
    this.isScanning.set(true);
    this.aiProgress.setSize(1);
    this.followScan(
      this.service.scanSheet(this.routeId(), file, {
        progress: this.aiProgress,
        resumeKey: this.resumeKey(),
      }),
    );
  }

  /** Re-attaches to a scan that was running before a reload (QUI-1020). */
  private tryResume(): void {
    if (this.isScanning() || this.currentStep() !== 1 || this.selectedFile()) {
      return;
    }
    const resumed = this.service.resumeScan(this.routeId(), {
      progress: this.aiProgress,
    });
    if (!resumed) return;
    this.currentStep.set(2);
    this.isScanning.set(true);
    this.followScan(resumed);
  }

  /** scan -> match with the same handlers for a fresh or a resumed job. */
  private followScan(scan$: Observable<RouteSheetScanResult>): void {
    this.scanSub?.unsubscribe();
    this.scanSub = scan$
      .pipe(
        switchMap((scan) => {
          this.scanResult.set(scan);
          return this.service.matchStops(this.routeId(), scan);
        }),
        catchError((err: unknown) => {
          // The progress panel already explains the failure by category;
          // the selected file is kept so the user can retry.
          if (!(err instanceof AiScanJobError)) {
            const msg =
              err instanceof HttpErrorResponse
                ? parseApiError(err).userMessage
                : (err as Error | null)?.message ||
                  'Error al procesar la hoja de ruta';
            this.toast.error(msg);
          }
          if (!this.aiProgress.error()) this.aiProgress.onFailed(err);
          this.isScanning.set(false);
          return of(null);
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((match) => {
        this.isScanning.set(false);
        if (!match) return;
        this.matchResult.set(match);
        this.editableStops.set(match.stops.map((s) => this.toEditable(s)));
        this.currentStep.set(3);
      });
  }

  /** Back to the upload step after a failure, keeping the selected file. */
  backToUpload(): void {
    this.aiProgress.reset();
    this.currentStep.set(1);
  }

  /** Build an editable review row from a backend matched stop. */
  private toEditable(s: RouteSheetMatchedStop): EditableStopDecision {
    const ex = s.extracted;
    const currentStatus = s.current?.status ?? null;
    const alreadySettled =
      s.stop_id !== null &&
      currentStatus !== null &&
      TERMINAL_STOP_STATUSES.includes(currentStatus);
    const isPrepaid = !!s.current?.is_prepaid;
    const netTotal = s.current?.grand_total ?? 0;
    return {
      stop_id: s.stop_id,
      stop_sequence: s.stop_sequence,
      remision_number: s.remision_number ?? ex.remision_number,
      match_method: s.match_method,
      net_total: netTotal,
      current_collected: s.current?.collected_amount ?? 0,
      current_status: currentStatus,
      already_settled: alreadySettled,
      is_prepaid: isPrepaid,
      pending_amount: isPrepaid ? 0 : (s.current?.pending_amount ?? netTotal),
      order_id: s.current?.order_id ?? null,
      order_balance: s.current?.order_balance ?? null,
      card_due_amount: cardTerminalDue(s.current),
      // Delivery suggestion only: what the sheet does not mark as delivered
      // stays pending (rejecting/releasing needs a reason from the operator).
      outcome: s.suggested_outcome ?? (ex.delivered ? 'delivered' : 'pending'),
      partial: null,
      reason: '',
      // Collection is NOT assumed: what the AI read, or 0. Never collected on
      // a prepaid order.
      collected_amount: isPrepaid ? 0 : (ex.collected_amount ?? 0),
      payment_method: ex.payment_method ?? 'cash',
      notes: ex.notes ?? '',
      withholding_enabled: false,
      retefuente: 0,
      reteiva: 0,
      reteica: 0,
    };
  }

  /** Spanish label for a terminal stop status (shown in the conciliada chip). */
  settledStatusLabel(status: string | null): string {
    switch (status) {
      case 'delivered':
        return 'Entregada';
      case 'rejected':
        return 'Rechazada';
      case 'released':
        return 'Liberada';
      case 'partial':
        return 'Entregada parcialmente';
      default:
        return 'Liquidada';
    }
  }

  // ============================================================
  // Review step actions (humano siempre confirma antes de persistir)
  // ============================================================

  updateOutcome(index: number, event: Event): void {
    const outcome = (event.target as HTMLSelectElement).value as RouteSheetStopOutcome;
    // Only a delivered stop carries a collection: leaving "delivered" clears it
    // so a rejected / released / pending stop never sends money.
    this.patchStop(
      index,
      outcome === 'delivered'
        ? { outcome, partial: null }
        : outcome === 'partial'
          ? { outcome }
          : {
            outcome,
            partial: null,
            collected_amount: 0,
            withholding_enabled: false,
            retefuente: 0,
            reteiva: 0,
            reteica: 0,
          },
    );
  }

  /**
   * Editor value of a partial row. The collection is prefilled with the
   * expected amount only when that amount changes (units / collection mode),
   * so editing a note never overwrites what the operator typed.
   */
  updatePartial(index: number, value: PartialDeliveryValue): void {
    const stop = this.editableStops()[index];
    if (!stop || stop.outcome !== 'partial') return;
    const amountChanged = stop.partial?.expected_amount !== value.expected_amount;
    this.patchStop(
      index,
      amountChanged && !this.owesNothing(stop)
        ? { partial: value, collected_amount: value.expected_amount }
        : { partial: value },
    );
  }

  updateReason(index: number, value: string): void {
    this.patchStop(index, { reason: value ?? '' });
  }

  updateCollected(index: number, value: number | null): void {
    const amount = value == null || value < 0 ? 0 : Number(value);
    this.patchStop(index, { collected_amount: amount });
  }

  updatePaymentMethod(index: number, event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    this.patchStop(index, { payment_method: value });
  }

  updateNotes(index: number, value: string): void {
    this.patchStop(index, { notes: value });
  }

  /** Toggle the withholding-capture section for a withholding-agent customer. */
  updateWithholdingEnabled(index: number, event: Event): void {
    const enabled = (event.target as HTMLInputElement).checked;
    // When disabling, zero the breakdown so it never reaches the payload.
    this.patchStop(
      index,
      enabled
        ? { withholding_enabled: true }
        : { withholding_enabled: false, retefuente: 0, reteiva: 0, reteica: 0 },
    );
  }

  updateWithholdingField(
    index: number,
    field: 'retefuente' | 'reteiva' | 'reteica',
    value: number | null,
  ): void {
    const amount = value == null || value < 0 ? 0 : Number(value);
    this.patchStop(index, { [field]: amount });
  }

  private patchStop(index: number, patch: Partial<EditableStopDecision>): void {
    const stops = [...this.editableStops()];
    stops[index] = { ...stops[index], ...patch };
    this.editableStops.set(stops);
  }

  // ============================================================
  // Confirm
  // ============================================================

  onConfirm(): void {
    // Guard de reentrada: un doble clic no debe liquidar la ruta dos veces.
    if (this.isConfirming()) return;

    const file = this.selectedFile();
    const scan = this.scanResult();
    if (!file) {
      this.toast.error('Adjunta de nuevo la hoja de ruta para poder liquidar.');
      return;
    }

    // El botón sigue habilitado a propósito: en vez de quedar inerte, el clic
    // lleva al usuario a la casilla de verificación y la resalta.
    if (!this.aiAck()) {
      this.ackBlock()?.requestAttention();
      return;
    }

    // Guard: never submit an under-collected delivery (no partial payments).
    if (this.hasUndercollectedDelivery()) {
      this.toast.error(
        'Hay paradas entregadas cuyo cobro no cubre lo que se debe. Confirma el cobro completo o cambia el resultado: no se permiten pagos parciales.',
      );
      return;
    }

    if (this.hasMissingReason()) {
      this.toast.error('Indica el motivo de cada parada rechazada o liberada.');
      return;
    }

    if (this.duplicatedStopIds().size > 0) {
      this.toast.error(
        'Hay filas que apuntan a la misma parada. Descarta las repetidas: cada parada se liquida una sola vez.',
      );
      return;
    }

    // Only send resolved, NOT-yet-settled stops. Already-terminal stops are
    // reconciled by the backend (returned in `skipped`); re-sending them is
    // unnecessary and was the source of the previous 400.
    // Pending rows are not sent: the stop stays as it is.
    const stops: ConfirmRouteSheetStopDto[] = this.keptStops()
      .filter(
        (s) => s.stop_id !== null && !s.already_settled && s.outcome !== 'pending',
      )
      .map((s) => {
        const result = s.outcome as 'delivered' | 'partial' | 'rejected' | 'released';
        const collectable = this.isCollectable(s);
        const decision: ConfirmRouteSheetStopDto = {
          stop_id: s.stop_id as number,
          delivered: result === 'delivered' || result === 'partial',
          result,
          // Only a delivered, not prepaid stop is collected.
          collected_amount: collectable ? s.collected_amount : 0,
          payment_method:
            collectable && s.collected_amount > 0
              ? s.payment_method || undefined
              : undefined,
          notes: s.notes || undefined,
        };
        if (result === 'rejected' || result === 'released') decision.reason = s.reason.trim();
        if (result === 'partial' && s.partial) {
          decision.partial_items = s.partial.partial_items;
          decision.partial_collection_mode = s.partial.partial_collection_mode;
        }
        // Withholding-agent stops: carry the captured breakdown so the backend
        // settles the order 100% (cash + withholding certificate, no AR) and
        // does not 400 on its withholding-agent validation. Only non-zero lines.
        if (collectable && this.rowWithholding(s) > 0) {
          const breakdown: {
            retefuente?: number;
            reteiva?: number;
            reteica?: number;
          } = {};
          if (s.retefuente > 0) breakdown.retefuente = s.retefuente;
          if (s.reteiva > 0) breakdown.reteiva = s.reteiva;
          if (s.reteica > 0) breakdown.reteica = s.reteica;
          decision.withholding_breakdown = breakdown;
        }
        return decision;
      });

    if (stops.length === 0) {
      this.toast.error(
        'No hay paradas para liquidar: todas están ya liquidadas o marcadas como pendientes.',
      );
      return;
    }

    const dto: ConfirmRouteSheetDto = {
      stops,
      scan_result: scan ?? undefined,
    };

    this.isConfirming.set(true);
    this.service
      .confirmScan(this.routeId(), file, dto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.isConfirming.set(false);
          this.showConfirmSummary(res);
          // Hand the fully-updated route back to the parent so it can refresh
          // the detail without a second GET round-trip.
          this.confirmed.emit(res.route);
          this.closeAndReset();
        },
        error: (err: any) => {
          this.isConfirming.set(false);
          this.toast.error(this.mapConfirmError(err));
        },
      });
  }

  /**
   * Summarize the idempotent settle response: how many stops were settled,
   * how many were reconciled (already settled / not in route), which ones need
   * a cash decision from the operator, and list any per-stop errors so the
   * operator can react instead of seeing a raw toast.
   */
  private showConfirmSummary(res: ConfirmRouteSheetResult): void {
    const settled = res.settled?.length ?? 0;
    const allSkipped = res.skipped ?? [];
    const errors = res.errors ?? [];

    // Un cobro corto NO es una conciliación silenciosa: la parada quedó SIN
    // liquidar esperando que el operador decida rechazarla o cobrarla completa.
    // Se separa del resto de `skipped` para que no se lea como "ya estaba lista".
    const shortPayment = allSkipped.filter(
      (s) => s.reason === 'short_payment_requires_decision',
    );
    const undecided = allSkipped.filter((s) => s.reason === 'outcome_required');
    const reconciled = allSkipped.length - shortPayment.length - undecided.length;

    const summary = `Liquidadas: ${settled} / Conciliadas: ${reconciled} / Pendientes de decisión: ${shortPayment.length} / Errores: ${errors.length}`;

    if (errors.length > 0) {
      const detail = errors
        .map((e) => `Parada #${e.stop_id}: ${e.message}`)
        .join('\n');
      // Keep the summary visible and surface the failing stops explicitly.
      this.toast.warning(`${summary}\n${detail}`);
      return;
    }

    if (shortPayment.length > 0) {
      const detail = shortPayment
        .map(
          (s) =>
            `Parada #${s.stop_id}: entregada con cobro insuficiente (${this.currencyFormat.format(s.collected_amount ?? 0)} de ${this.currencyFormat.format(s.net ?? 0)}). Decide: rechazarla o liquidarla con el cobro completo.`,
        )
        .join('\n');
      this.toast.warning(`${summary}\n${detail}`);
      return;
    }

    if (reconciled > 0) {
      this.toast.success(`${summary} (paradas ya liquidadas conciliadas)`);
      return;
    }

    this.toast.success(summary);
  }

  /**
   * Map known backend error codes to clear Spanish messages. In particular,
   * `DISPATCH_ROUTE_PARTIAL_DISABLED` is the 400 the backend returns if a
   * partial result ever reaches it — surface it instead of the raw string.
   */
  private mapConfirmError(err: any): string {
    const code = err?.error?.error_code || err?.error_code;
    if (code === 'DISPATCH_ROUTE_PARTIAL_DISABLED') {
      return 'No se permiten pagos parciales en una ruta: cada parada debe cobrarse completa o quedar como rechazada/liberada.';
    }
    return err?.message || 'Error al liquidar la ruta';
  }

  // ============================================================
  // Confidence / match badges
  // ============================================================

  confidenceVariant(confidence: number): 'success' | 'warning' | 'error' {
    if (confidence >= 80) return 'success';
    if (confidence >= 50) return 'warning';
    return 'error';
  }

  matchMethodLabel(method: RouteSheetMatchedStop['match_method']): string {
    switch (method) {
      case 'remision':
        return 'Por remisión';
      case 'sequence':
        return 'Por secuencia';
      default:
        return 'Sin emparejar';
    }
  }

  matchMethodVariant(
    method: RouteSheetMatchedStop['match_method'],
  ): 'success' | 'warning' | 'error' {
    switch (method) {
      case 'remision':
        return 'success';
      case 'sequence':
        return 'warning';
      default:
        return 'error';
    }
  }

  // ============================================================
  // Modal lifecycle
  // ============================================================

  onOpenChange(open: boolean): void {
    if (!open) this.closeAndReset();
  }

  onCancel(): void {
    this.closeAndReset();
  }

  resetWizard(): void {
    this.scanSub?.unsubscribe();
    this.scanSub = null;
    this.aiProgress.reset();
    // QUI-644: el descarte no debe sobrevivir al siguiente escaneo.
    this.discardedIndexes.set(new Set());
    this.currentStep.set(1);
    this.selectedFile.set(null);
    this.filePreviewUrl.set(null);
    this.fileError.set(null);
    this.isProcessingFile.set(false);
    this.isScanning.set(false);
    this.isConfirming.set(false);
    this.scanResult.set(null);
    this.matchResult.set(null);
    this.editableStops.set([]);
    // Obligatorio: el contenido proyectado en app-modal no se destruye al
    // cerrar, así que sin este reset la segunda apertura traería el check ya
    // marcado y el guard quedaría anulado.
    this.aiAck.set(false);
  }

  private closeAndReset(): void {
    this.resetWizard();
    this.closed.emit();
  }
}
