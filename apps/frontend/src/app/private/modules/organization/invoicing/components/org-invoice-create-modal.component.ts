import { Component, DestroyRef, computed, effect, inject, input, model, output, signal } from '@angular/core';
import { FormArray, FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { startWith } from 'rxjs';

import {
  ButtonComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  SelectorOption,
} from '../../../../../shared/components/index';
import { ApiErrorService } from '../../../../../core/services/api-error.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { toLocalDateString } from '../../../../../shared/utils/date.util';
import { OrganizationStoresService } from '../../stores/services/organization-stores.service';
import { OrgInventoryService } from '../../inventory/services/org-inventory.service';
import {
  OrgCreateInvoicePayload,
  OrgInvoiceDetail,
  OrgInvoicingService,
} from '../services/org-invoicing.service';

/**
 * F7a (F7-R11): «Nueva factura» / «Nuevo documento soporte» from the
 * organization. The establishment is mandatory (no «Todos»): the document is
 * numbered with that store's assigned resolution (F8) and emitted under that
 * store's plan (R5). Stores and suppliers are shown by name, never by id.
 */
@Component({
  selector: 'app-org-invoice-create-modal',
  standalone: true,
  imports: [ReactiveFormsModule, ModalComponent, InputComponent, SelectorComponent, ButtonComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      (cancel)="close()"
      [title]="title()"
      size="lg"
    >
      <form class="space-y-4 p-4" [formGroup]="form" (ngSubmit)="submit()" data-testid="org-invoice-create-form">
        <app-selector
          label="Establecimiento"
          formControlName="store_id"
          [required]="true"
          [options]="storeOptions()"
          placeholder="Elige la tienda que emite"
        />

        @if (mode() === 'support') {
          <app-selector
            label="Tipo"
            formControlName="invoice_type"
            [required]="true"
            [options]="supportTypeOptions"
          />
          <app-selector
            label="Proveedor"
            formControlName="supplier_id"
            [required]="true"
            [options]="supplierOptions()"
            placeholder="Elige el proveedor"
          />
        } @else {
          <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
            <app-input label="Cliente" formControlName="customer_name" [required]="true" />
            <app-input label="Número de documento" formControlName="customer_tax_id" [required]="true" />
            <app-input label="Correo del cliente" type="email" formControlName="customer_email" />
          </div>
        }

        <app-input label="Fecha de emisión" type="date" formControlName="issue_date" [required]="true" />

        <div class="space-y-2" formArrayName="items">
          <p class="text-sm font-medium text-text-primary">Conceptos</p>
          @for (line of items.controls; track $index; let i = $index) {
            <div class="grid grid-cols-1 gap-2 md:grid-cols-[1fr_7rem_9rem_auto]" [formGroupName]="i">
              <app-input label="Descripción" formControlName="description" [required]="true" />
              <app-input label="Cantidad" type="number" formControlName="quantity" [required]="true" />
              <app-input label="Precio unitario" type="number" formControlName="unit_price" [required]="true" />
              @if (items.length > 1) {
                <button
                  type="button"
                  class="min-h-11 self-end rounded-md border border-border px-3 text-sm text-text-secondary"
                  (click)="removeLine(i)"
                >
                  Quitar
                </button>
              }
            </div>
          }
          <button
            type="button"
            class="min-h-11 text-sm font-medium text-primary underline"
            (click)="addLine()"
          >
            Agregar concepto
          </button>
          <p class="text-sm text-text-secondary">Subtotal: {{ subtotalLabel() }}</p>
        </div>

        <label class="flex min-h-11 items-center gap-2 text-sm text-text-primary">
          <input type="checkbox" formControlName="emit_immediately" />
          Emitir ahora (numera con la resolución de la tienda y lo envía a la DIAN)
        </label>

        @if (error(); as msg) {
          <p class="text-sm text-error" role="alert" data-testid="org-invoice-create-error">{{ msg }}</p>
        }

        <div class="flex justify-end gap-2">
          <app-button variant="outline" type="button" (clicked)="close()">Cancelar</app-button>
          <app-button
            type="submit"
            [disabled]="!canSubmit()"
            [loading]="saving()"
            data-testid="org-invoice-create-submit"
          >
            {{ mode() === 'support' ? 'Crear documento soporte' : 'Crear factura' }}
          </app-button>
        </div>
      </form>
    </app-modal>
  `,
})
export class OrgInvoiceCreateModalComponent {
  private readonly fb = inject(FormBuilder);
  private readonly service = inject(OrgInvoicingService);
  private readonly stores = inject(OrganizationStoresService);
  private readonly inventory = inject(OrgInventoryService);
  private readonly errors = inject(ApiErrorService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model(false);
  readonly mode = input<'invoice' | 'support'>('invoice');
  readonly created = output<OrgInvoiceDetail>();

  readonly saving = signal(false);
  readonly error = signal<string | null>(null);
  readonly storeOptions = signal<SelectorOption[]>([]);
  readonly supplierOptions = signal<SelectorOption[]>([]);

  readonly supportTypeOptions: SelectorOption[] = [
    { value: 'support_document', label: 'Documento soporte' },
    { value: 'support_adjustment_note', label: 'Nota de ajuste al documento soporte' },
  ];

  readonly form = this.fb.group({
    store_id: this.fb.control<number | null>(null, Validators.required),
    invoice_type: this.fb.control<string>('sales_invoice', Validators.required),
    supplier_id: this.fb.control<number | null>(null),
    customer_name: this.fb.control<string>(''),
    customer_tax_id: this.fb.control<string>(''),
    customer_email: this.fb.control<string>('', Validators.email),
    issue_date: this.fb.control<string>(toLocalDateString(), Validators.required),
    emit_immediately: this.fb.control<boolean>(false),
    items: this.fb.array([this.newLine()]),
  });

  private readonly formStatus = toSignal(
    this.form.statusChanges.pipe(startWith(this.form.status)),
    { initialValue: this.form.status },
  );
  private readonly formValue = toSignal(
    this.form.valueChanges.pipe(startWith(this.form.getRawValue())),
    { initialValue: this.form.getRawValue() },
  );

  readonly canSubmit = computed(() => this.formStatus() === 'VALID' && !this.saving());
  readonly title = computed(() =>
    this.mode() === 'support' ? 'Nuevo documento soporte' : 'Nueva factura',
  );
  readonly subtotalLabel = computed(() => {
    const lines = (this.formValue().items ?? []) as Array<{ quantity?: unknown; unit_price?: unknown }>;
    const total = lines.reduce(
      (sum, l) => sum + Number(l.quantity || 0) * Number(l.unit_price || 0),
      0,
    );
    return this.currency.format(total);
  });

  get items(): FormArray {
    return this.form.controls.items as FormArray;
  }

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      this.reset();
      this.loadOptions();
    });
  }

  addLine(): void {
    this.items.push(this.newLine());
  }

  removeLine(index: number): void {
    if (this.items.length > 1) this.items.removeAt(index);
  }

  close(): void {
    this.isOpen.set(false);
  }

  submit(): void {
    if (!this.canSubmit()) return;
    const v = this.form.getRawValue();
    const payload: OrgCreateInvoicePayload = {
      store_id: Number(v.store_id),
      invoice_type: (this.mode() === 'support' ? v.invoice_type : 'sales_invoice') as OrgCreateInvoicePayload['invoice_type'],
      issue_date: v.issue_date as string,
      emit_immediately: v.emit_immediately === true,
      client_request_id: this.requestId,
      items: (v.items as Array<{ description: string; quantity: unknown; unit_price: unknown }>).map(
        (l) => ({
          description: String(l.description).trim(),
          quantity: Number(l.quantity),
          unit_price: Number(l.unit_price),
        }),
      ),
      ...(this.mode() === 'support'
        ? { supplier_id: Number(v.supplier_id) }
        : {
            customer_name: String(v.customer_name).trim(),
            customer_tax_id: String(v.customer_tax_id).trim(),
            ...(v.customer_email ? { customer_email: String(v.customer_email).trim() } : {}),
          }),
    };
    const request =
      this.mode() === 'support'
        ? this.service.createSupportDocument(payload)
        : this.service.createInvoice(payload);
    this.saving.set(true);
    this.error.set(null);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        this.saving.set(false);
        this.created.emit(res.data);
        this.close();
      },
      error: (err) => {
        this.saving.set(false);
        // The plan denial also opens the global «Ver planes y mejorar»
        // paywall (subscription interceptor); the draft is kept by the API.
        this.error.set(this.errors.humanize(err, 'No se pudo crear el documento.'));
      },
    });
  }

  private requestId = this.newRequestId();

  private reset(): void {
    this.requestId = this.newRequestId();
    this.error.set(null);
    this.items.clear();
    this.items.push(this.newLine());
    const support = this.mode() === 'support';
    this.form.reset({
      store_id: null,
      invoice_type: support ? 'support_document' : 'sales_invoice',
      supplier_id: null,
      customer_name: '',
      customer_tax_id: '',
      customer_email: '',
      issue_date: toLocalDateString(),
      emit_immediately: false,
    });
    const required = Validators.required;
    this.toggleRequired('supplier_id', support, required);
    this.toggleRequired('customer_name', !support, required);
    this.toggleRequired('customer_tax_id', !support, required);
  }

  private toggleRequired(
    name: 'supplier_id' | 'customer_name' | 'customer_tax_id',
    on: boolean,
    validator: typeof Validators.required,
  ): void {
    const control = this.form.controls[name];
    if (on) control.addValidators(validator);
    else control.removeValidators(validator);
    control.updateValueAndValidity({ emitEvent: true });
  }

  private loadOptions(): void {
    this.stores
      .getAllStores()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) =>
          this.storeOptions.set(rows.map((s) => ({ value: s.id, label: s.name }))),
        error: () => this.storeOptions.set([]),
      });
    if (this.mode() !== 'support') return;
    this.inventory
      .getSuppliers({ limit: 100 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) =>
          this.supplierOptions.set(
            (res.data ?? []).map((s) => ({ value: s.id, label: s.name })),
          ),
        error: () => this.supplierOptions.set([]),
      });
  }

  private newLine() {
    return this.fb.group({
      description: this.fb.control<string>('', Validators.required),
      quantity: this.fb.control<number | null>(1, [Validators.required, Validators.min(0.0001)]),
      unit_price: this.fb.control<number | null>(null, [Validators.required, Validators.min(0)]),
    });
  }

  private newRequestId(): string {
    return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
  }
}
