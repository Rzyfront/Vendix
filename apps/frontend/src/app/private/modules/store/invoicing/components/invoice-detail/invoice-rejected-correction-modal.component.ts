import {
  ChangeDetectionStrategy,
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
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  FormArray,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';

import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../../shared/components/selector/selector.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { AlertBannerComponent } from '../../../../../../shared/components/alert-banner/alert-banner.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { InvoicingService } from '../../services/invoicing.service';
import {
  CorrectRejectedInvoiceDto,
  Invoice,
} from '../../interfaces/invoice.interface';
import { describeApiFailure } from '../../utils/invoicing-errors.util';
import {
  REJECTED_INVOICE_CORRECTION_SCOPE,
  rejectedCorrectionAcquirerMode,
  toDianDocumentTypeCode,
} from './invoice-rejected-correction.util';

/** DIAN identification codes accepted by the backend (`customer_document_type`). */
const DOCUMENT_TYPE_OPTIONS: SelectorOption[] = [
  { value: '13', label: 'Cédula de ciudadanía' },
  { value: '31', label: 'NIT' },
  { value: '22', label: 'Cédula de extranjería' },
  { value: '41', label: 'Pasaporte' },
  { value: '12', label: 'Tarjeta de identidad' },
  { value: '42', label: 'Documento de identificación extranjero' },
];

type LineForm = FormGroup<{
  id: FormControl<number>;
  description: FormControl<string>;
  unit_code: FormControl<string>;
}>;

interface LineContext {
  id: number;
  quantity: string;
  originalDescription: string;
  originalUnitCode: string;
}

/**
 * QUI-1114 — corrects a DIAN-rejected invoice before resending it with the
 * same number (Rafael, option A): acquirer data, codes and descriptions;
 * nothing that changes the amount charged. Quantities, prices and taxes are
 * shown read-only on purpose; changing them is void + re-invoice.
 *
 * Only the fields the user changed are sent, so a prefilled value the backend
 * would now refuse (an old snapshot) never blocks an unrelated fix.
 */
@Component({
  selector: 'vendix-invoice-rejected-correction-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ReactiveFormsModule,
    ModalComponent,
    ButtonComponent,
    InputComponent,
    SelectorComponent,
    IconComponent,
    AlertBannerComponent,
  ],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      [title]="'Corregir factura ' + (invoice()?.invoice_number ?? '')"
      size="lg"
    >
      <div class="p-4 space-y-4">
        <app-alert-banner variant="info" heading="Qué se puede corregir">
          {{ scopeMessage }}
        </app-alert-banner>

        <section class="space-y-3">
          <div class="flex items-center gap-2">
            <app-icon name="user" [size]="15" class="text-text-secondary" />
            <h4 class="text-sm font-semibold text-text-primary">Cliente</h4>
          </div>

          @switch (acquirerMode()) {
            @case ('editable') {
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <app-input
                  class="sm:col-span-2"
                  label="Nombre o razón social"
                  [formControl]="form.controls.customer_name"
                  [maxlength]="255"
                ></app-input>
                <app-selector
                  label="Tipo de documento"
                  placeholder="Selecciona"
                  [options]="documentTypeOptions"
                  [formControl]="form.controls.customer_document_type"
                ></app-selector>
                <app-input
                  label="Número de documento"
                  [formControl]="form.controls.customer_tax_id"
                  [maxlength]="50"
                ></app-input>
                @if (form.controls.customer_document_type.value === '31') {
                  <app-input
                    label="Dígito de verificación"
                    helperText="Si lo dejas vacío, se calcula del NIT."
                    [formControl]="form.controls.customer_verification_digit"
                    [maxlength]="1"
                  ></app-input>
                }
                <app-input
                  label="Correo"
                  type="email"
                  [formControl]="form.controls.customer_email"
                  [maxlength]="255"
                ></app-input>
                <app-input
                  label="Teléfono"
                  [formControl]="form.controls.customer_phone"
                  [maxlength]="50"
                ></app-input>
              </div>
            }
            @case ('customer_record') {
              <p class="text-sm text-text-secondary">
                Los datos del cliente de esta factura salen de su ficha. Si la DIAN
                señaló un dato del cliente, corrígelo en <strong>Clientes</strong> y
                vuelve a enviar la factura: el reenvío toma los datos actualizados
                con el mismo número.
              </p>
            }
            @case ('final_consumer') {
              <p class="text-sm text-text-secondary">
                Esta factura es a Consumidor final. Pasarla a nombre de un cliente
                cambia su titular: en ese caso anúlala y vuelve a facturar.
              </p>
            }
            @case ('frozen') {
              <p class="text-sm text-text-secondary">
                El cliente de esta factura viene congelado de su origen (contrato o
                cuenta de la orden). Si el cliente está mal, anúlala y vuelve a
                facturar.
              </p>
            }
          }
        </section>

        <section class="space-y-3">
          <div class="flex items-center gap-2">
            <app-icon name="list" [size]="15" class="text-text-secondary" />
            <h4 class="text-sm font-semibold text-text-primary">Líneas</h4>
          </div>

          @for (line of form.controls.items.controls; track line.controls.id.value; let i = $index) {
            <div class="rounded-lg border border-border p-3 space-y-2">
              <p class="text-xs text-text-secondary">
                Línea {{ i + 1 }} · Cantidad {{ lineContext()[i]?.quantity }} (no se modifica)
              </p>
              <div class="grid grid-cols-1 sm:grid-cols-4 gap-3">
                <app-input
                  class="sm:col-span-3"
                  label="Descripción"
                  [formControl]="line.controls.description"
                  [maxlength]="300"
                ></app-input>
                <app-input
                  label="Código de unidad"
                  helperText="Ej.: EA, NIU, KGM, MTR"
                  [formControl]="line.controls.unit_code"
                  [maxlength]="5"
                ></app-input>
              </div>
            </div>
          } @empty {
            <p class="text-sm text-text-secondary">La factura no tiene líneas para corregir.</p>
          }
        </section>

        @if (errorMessage(); as message) {
          <p class="text-sm text-error" role="alert">{{ message }}</p>
        }
      </div>

      <div slot="footer" class="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
        <app-button
          variant="outline"
          class="w-full sm:w-auto"
          [disabled]="saving()"
          (clicked)="isOpen.set(false)"
        >
          Cancelar
        </app-button>
        <app-button
          variant="primary"
          class="w-full sm:w-auto"
          [loading]="saving()"
          [disabled]="saving()"
          (clicked)="save()"
        >
          Guardar corrección
        </app-button>
      </div>
    </app-modal>
  `,
})
export class InvoiceRejectedCorrectionModalComponent {
  readonly isOpen = model<boolean>(false);
  readonly invoice = input<Invoice | null>(null);
  /** Emitted with the corrected invoice so the parent can reload it. */
  readonly corrected = output<Invoice>();

  private readonly invoicingService = inject(InvoicingService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly scopeMessage = REJECTED_INVOICE_CORRECTION_SCOPE;
  readonly documentTypeOptions = DOCUMENT_TYPE_OPTIONS;

  readonly saving = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly lineContext = signal<LineContext[]>([]);

  readonly acquirerMode = computed(() =>
    rejectedCorrectionAcquirerMode(this.invoice()),
  );

  readonly form = new FormGroup({
    customer_name: new FormControl('', { nonNullable: true }),
    customer_document_type: new FormControl('', { nonNullable: true }),
    customer_tax_id: new FormControl('', { nonNullable: true }),
    customer_verification_digit: new FormControl('', { nonNullable: true }),
    customer_email: new FormControl('', {
      nonNullable: true,
      validators: [Validators.email],
    }),
    customer_phone: new FormControl('', { nonNullable: true }),
    items: new FormArray<LineForm>([]),
  });

  /** Snapshot the form was filled with: only what differs from it is sent. */
  private initialAcquirer: Record<string, string> = {};

  constructor() {
    // Refill the form every time the modal opens, from the invoice it shows.
    effect(() => {
      const open = this.isOpen();
      const inv = this.invoice();
      if (!open || !inv) return;
      untracked(() => this.fill(inv));
    });
  }

  private fill(inv: Invoice): void {
    this.errorMessage.set(null);
    this.initialAcquirer = {
      customer_name: inv.customer_name ?? '',
      customer_document_type: toDianDocumentTypeCode(inv.customer_document_type),
      customer_tax_id: inv.customer_tax_id ?? '',
      customer_verification_digit:
        inv.customer_verification_digit != null
          ? String(inv.customer_verification_digit)
          : '',
      customer_email: inv.customer_email ?? '',
      customer_phone: inv.customer_phone ?? '',
    };
    this.form.patchValue(this.initialAcquirer);

    const lines = inv.invoice_items ?? [];
    const items = this.form.controls.items;
    items.clear();
    const context: LineContext[] = [];
    for (const line of lines) {
      const description = line.description ?? line.product_name ?? '';
      const unit_code = line.unit_code ?? '';
      items.push(
        new FormGroup({
          id: new FormControl(line.id, { nonNullable: true }),
          description: new FormControl(description, {
            nonNullable: true,
            validators: [Validators.required, Validators.maxLength(300)],
          }),
          unit_code: new FormControl(unit_code, {
            nonNullable: true,
            validators: [Validators.maxLength(5)],
          }),
        }),
      );
      context.push({
        id: line.id,
        quantity: String(line.quantity ?? ''),
        originalDescription: description,
        originalUnitCode: unit_code,
      });
    }
    this.lineContext.set(context);
    this.form.markAsPristine();
  }

  /** Builds the payload with only the changed fields. */
  private buildPayload(): CorrectRejectedInvoiceDto {
    const payload: CorrectRejectedInvoiceDto = {};
    if (this.acquirerMode() === 'editable') {
      const value = this.form.getRawValue();
      const keys = [
        'customer_name',
        'customer_document_type',
        'customer_tax_id',
        'customer_verification_digit',
        'customer_email',
        'customer_phone',
      ] as const;
      for (const key of keys) {
        const next = (value[key] ?? '').trim();
        if (next !== (this.initialAcquirer[key] ?? '').trim()) {
          payload[key] = next;
        }
      }
    }

    const context = this.lineContext();
    const items = this.form.controls.items.getRawValue().flatMap((line, i) => {
      const original = context[i];
      const description = line.description.trim();
      const unit_code = line.unit_code.trim().toUpperCase();
      const change: { id: number; description?: string; unit_code?: string } = {
        id: line.id,
      };
      if (original && description !== original.originalDescription.trim()) {
        change.description = description;
      }
      if (
        original &&
        unit_code &&
        unit_code !== original.originalUnitCode.trim().toUpperCase()
      ) {
        change.unit_code = unit_code;
      }
      return Object.keys(change).length > 1 ? [change] : [];
    });
    if (items.length) payload.items = items;
    return payload;
  }

  save(): void {
    const inv = this.invoice();
    if (!inv || this.saving()) return;

    this.form.markAllAsTouched();
    if (this.form.invalid) {
      this.errorMessage.set(
        'Revisa los campos marcados: cada línea necesita descripción (máximo 300 caracteres) y el código de unidad tiene máximo 5.',
      );
      return;
    }

    const payload = this.buildPayload();
    if (Object.keys(payload).length === 0) {
      this.errorMessage.set('No cambiaste ningún dato.');
      return;
    }

    this.errorMessage.set(null);
    this.saving.set(true);
    this.invoicingService
      .correctRejectedInvoice(inv.id, payload)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.saving.set(false);
          this.toast.success(
            response?.message ||
              'Factura corregida. Ya puedes reenviarla a la DIAN.',
          );
          this.isOpen.set(false);
          this.corrected.emit(response?.data ?? inv);
        },
        error: (error: unknown) => {
          this.saving.set(false);
          this.errorMessage.set(describeApiFailure(error).message);
        },
      });
  }
}
