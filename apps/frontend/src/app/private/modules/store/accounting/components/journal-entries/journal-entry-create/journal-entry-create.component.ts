import { Component, DestroyRef, input, output, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DecimalPipe } from '@angular/common';
import { ReactiveFormsModule, FormBuilder, FormArray, Validators } from '@angular/forms';
import { Actions, ofType } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { Observable, Subject, debounceTime, switchMap, of, catchError, map, take } from 'rxjs';
import { AccountingService } from '../../../services/accounting.service';

import {
  FiscalPeriod,
  CreateJournalEntryDto,
  SourceDocumentOption,
} from '../../../interfaces/accounting.interface';
import {
  createEntry,
  createEntryFailure,
  createEntrySuccess,
} from '../../../state/actions/accounting.actions';
import { selectOpenFiscalPeriods } from '../../../state/selectors/accounting.selectors';
import {
  AccountSelectComponent,
  AlertBannerComponent,
  ModalComponent,
  ButtonComponent,
  InputComponent,
  SelectorComponent,
  TextareaComponent,
  IconComponent,
  ToastService,
} from '../../../../../../../shared/components/index';
import { toLocalDateString } from '../../../../../../../shared/utils/date.util';
// F-225 (ADR-16): mismo kernel de dinero que `pos-cart.service.ts` — ver
// `apps/frontend/tsconfig.app.json` (`paths`). `Math.abs(a - b) < 0.01`
// exige diferencia CERO centavos (no tolera ni 1); la traducción fiel es
// `!differsByAtLeastCents(a, b, 1)` (umbral por defecto), no `2`.
import { differsByAtLeastCents } from '@money-kernel/money-compare';

/** QUI-1112: concepto obligatorio (no vale solo espacios). */
const CONCEPT_REQUIRED = [Validators.required, Validators.pattern(/\S/)];

@Component({
  selector: 'vendix-journal-entry-create',
  standalone: true,
  imports: [
    DecimalPipe,
    ReactiveFormsModule,
    AccountSelectComponent,
    AlertBannerComponent,
    ModalComponent,
    ButtonComponent,
    InputComponent,
    SelectorComponent,
    TextareaComponent,
    IconComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onClose()"
      [canClose]="canClose"
      title="Nuevo Asiento Contable"
      size="xl"
    >
      <div class="p-4 space-y-4 max-h-[70vh] overflow-y-auto">
        <form [formGroup]="form">
          <!-- Header Fields -->
          <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
            <app-selector
              label="Tipo de Asiento"
              formControlName="entry_type"
              [options]="entry_type_options"
              [required]="true"
            ></app-selector>

            <app-selector
              label="Periodo Fiscal"
              formControlName="fiscal_period_id"
              [options]="fiscal_period_options"
              [required]="true"
            ></app-selector>

            <app-input
              label="Fecha del Asiento"
              type="date"
              formControlName="entry_date"
              [control]="form.get('entry_date')"
              [required]="true"
            ></app-input>
          </div>

          <!-- FT1 · RT1.5 (DT-46): origen solo de la lista de documentos existentes -->
          <div class="mt-4 grid grid-cols-1 md:grid-cols-3 gap-4" data-testid="source-document-picker">
            <app-selector
              label="Documento origen"
              [options]="source_type_options()"
              [value]="source_document_type()"
              placeholder="Nota de contabilidad (sin documento)"
              (valueChange)="onSourceTypeChange($event)"
            ></app-selector>
            @if (source_document_type()) {
              <div class="md:col-span-2">
                <app-selector
                  label="Buscar documento"
                  [searchable]="true"
                  [remoteSearch]="true"
                  searchPlaceholder="Número, tercero o fecha…"
                  placeholder="Elige un documento de la lista"
                  [options]="source_document_options()"
                  [value]="source_document_id()"
                  (searchChange)="onSourceSearch($event)"
                  (valueChange)="onSourceDocumentChange($event)"
                ></app-selector>
                @if (!source_document_id()) {
                  <p class="mt-1 text-xs text-text-secondary">
                    Solo puedes elegir un documento existente; si no eliges ninguno, el asiento queda como «Nota de contabilidad» y el concepto es obligatorio.
                  </p>
                }
              </div>
            }
          </div>

          <div class="mt-4">
            <!-- QUI-1112: sin documento origen es una «Nota de contabilidad»; su soporte es el concepto -->
            <app-textarea
              [label]="source_document_id() ? 'Concepto' : 'Concepto de la nota de contabilidad'"
              formControlName="description"
              [rows]="2"
              [required]="!source_document_id()"
              [helperText]="source_document_id() ? undefined : 'Explica el ajuste, saldo inicial o cierre que registra este asiento.'"
              placeholder="Ej. Ajuste de caja de enero"
            ></app-textarea>
          </div>

          <!-- Entry Lines -->
          <div class="mt-6">
            <div class="flex items-center justify-between mb-3">
              <h3 class="text-sm font-semibold text-text-primary">Líneas del Asiento</h3>
              <app-button variant="outline" size="sm" (clicked)="addLine()">
                <app-icon slot="icon" name="plus" [size]="14"></app-icon>
                Añadir Línea
              </app-button>
            </div>

            <!-- Lines Table Header -->
            <div class="hidden md:grid md:grid-cols-12 gap-2 px-3 py-2 bg-[var(--color-surface-secondary)] rounded-t-lg
                        text-xs font-semibold text-text-secondary uppercase border border-border">
              <div class="col-span-4">Cuenta</div>
              <div class="col-span-3">Descripción</div>
              <div class="col-span-2 text-right">Débito</div>
              <div class="col-span-2 text-right">Crédito</div>
              <div class="col-span-1"></div>
            </div>

            <!-- Lines -->
            <div formArrayName="lines" class="border-x border-b border-border rounded-b-lg divide-y divide-border">
              <!-- track by the FormGroup itself, not by index: each row owns an
                   app-account-select with its own search state, and index-tracking
                   would re-bind that state onto a different line when one is
                   removed from the middle. -->
              @for (line of lines.controls; track line; let i = $index) {
                <div [formGroupName]="i" class="grid grid-cols-1 md:grid-cols-12 gap-2 p-3 items-start">
                  <!-- Mobile labels -->
                  <div class="md:hidden text-xs font-medium text-text-secondary mb-1">Cuenta *</div>
                  <div class="col-span-1 md:col-span-4">
                    <!-- Server-side search: only the first 5 accounts load, the rest
                         arrive by typing. Each row instantiates its own selector, so
                         its query never leaks into a neighbouring line. -->
                    <app-account-select
                      formControlName="account_id"
                      placeholder="Seleccionar cuenta..."
                      [acceptsEntriesOnly]="true"
                    ></app-account-select>
                  </div>

                  <div class="md:hidden text-xs font-medium text-text-secondary mb-1 mt-2">Descripción</div>
                  <div class="col-span-1 md:col-span-3">
                    <app-input
                      formControlName="description"
                      [control]="line.get('description')"
                      placeholder="Descripción de la línea"
                    ></app-input>
                  </div>

                  <div class="grid grid-cols-2 gap-2 md:contents">
                    <div class="md:col-span-2">
                      <div class="md:hidden text-xs font-medium text-text-secondary mb-1">Débito</div>
                      <app-input
                        [currency]="true"
                        formControlName="debit_amount"
                        [control]="line.get('debit_amount')"
                        placeholder="0.00"
                        (input)="onDebitChange(i)"
                      ></app-input>
                    </div>
                    <div class="md:col-span-2">
                      <div class="md:hidden text-xs font-medium text-text-secondary mb-1">Crédito</div>
                      <app-input
                        [currency]="true"
                        formControlName="credit_amount"
                        [control]="line.get('credit_amount')"
                        placeholder="0.00"
                        (input)="onCreditChange(i)"
                      ></app-input>
                    </div>
                  </div>

                  <div class="col-span-1 flex items-center justify-end md:justify-center pt-1">
                    @if (lines.length > 2) {
                      <button type="button" (click)="removeLine(i)"
                              class="p-1.5 hover:bg-error-light rounded text-text-secondary hover:text-error">
                        <app-icon name="trash-2" [size]="14"></app-icon>
                      </button>
                    }
                  </div>
                </div>
              }
            </div>

            <!-- Totals Row -->
            <div class="grid grid-cols-1 md:grid-cols-12 gap-2 px-3 py-3 bg-[var(--color-surface-secondary)] rounded-lg mt-2
                        border border-border">
              <div class="col-span-7 text-sm font-semibold text-text-primary">
                Totales
              </div>
              <div class="col-span-2 text-right font-mono text-sm font-bold"
                   [class.text-success]="is_balanced"
                   [class.text-error]="!is_balanced">
                {{ total_debit | number:'1.2-2' }}
              </div>
              <div class="col-span-2 text-right font-mono text-sm font-bold"
                   [class.text-success]="is_balanced"
                   [class.text-error]="!is_balanced">
                {{ total_credit | number:'1.2-2' }}
              </div>
              <div class="col-span-1"></div>
            </div>

            <!-- Balance Warning -->
            @if (!is_balanced && lines.length >= 2) {
              <div class="mt-2 flex items-center gap-2 px-3 py-2 bg-error-light text-error rounded-lg text-sm">
                <app-icon name="alert-circle" [size]="16"></app-icon>
                <span>El asiento no está balanceado. El débito total debe ser igual al crédito total (diferencia: {{ difference | number:'1.2-2' }}).</span>
              </div>
            }

            @if (is_balanced && lines.length >= 2) {
              <div class="mt-2 flex items-center gap-2 px-3 py-2 bg-success-light text-success rounded-lg text-sm">
                <app-icon name="check-circle" [size]="16"></app-icon>
                <span>El asiento está balanceado.</span>
              </div>
            }
          </div>
        </form>
      </div>

      <div slot="footer">
        @if (submit_error(); as message) {
          <app-alert-banner
            variant="danger"
            icon="alert-circle"
            class="px-3 pt-3"
            data-testid="entry-error"
          >{{ message }}</app-alert-banner>
        }
        <div class="flex items-center justify-end gap-3 p-3 bg-[var(--color-surface-secondary)] rounded-b-xl border-t border-border">
          <app-button variant="outline" [disabled]="is_submitting()" (clicked)="onClose()">Cancelar</app-button>
          <app-button
            variant="primary"
            (clicked)="onSubmit()"
            [disabled]="form.invalid || !is_balanced || is_submitting()"
            [loading]="is_submitting()"
          >
            Crear Asiento
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class JournalEntryCreateComponent {
  readonly isOpen = input(false);
  readonly isOpenChange = output<boolean>();

  private fb = inject(FormBuilder);
  private store = inject(Store);
  private accountingService = inject(AccountingService);
  private destroyRef = inject(DestroyRef);
  private toast = inject(ToastService);

  // FT1 · RT1.5: origen elegido de la lista (nunca texto libre).
  readonly source_type_options = signal<{ value: string; label: string }[]>([]);
  readonly source_document_type = signal<string | null>(null);
  readonly source_document_id = signal<number | null>(null);
  readonly source_document_options = signal<{ value: number; label: string; description?: string }[]>([]);
  private readonly source_search$ = new Subject<string>();

  // No `leaf_accounts$` here any more: the account cell of every line is an
  // `app-account-select`, which searches the chart of accounts server-side and
  // loads only its first page. The old markup materialised the entire leaf PUC
  // (~600 rows per organization) as <option>s inside every line of the entry.
  open_periods$: Observable<FiscalPeriod[]> = this.store.select(selectOpenFiscalPeriods);

  is_submitting = signal(false);
  /** Por qué no se guardó; la ventana sigue abierta con lo escrito. */
  readonly submit_error = signal<string | null>(null);
  /** Mientras se guarda no se cierra: se perdería lo escrito si falla. */
  readonly canClose = () => !this.is_submitting();
  fiscal_period_options: { value: any; label: string }[] = [];

  // Solo los tipos que se pueden crear a mano (`EntryTypeEnum` del servidor).
  entry_type_options = [
    { value: 'manual', label: 'Manual' },
    { value: 'adjustment', label: 'Ajuste' },
    { value: 'closing', label: 'Cierre' },
    { value: 'opening', label: 'Apertura' },
  ];

  form = this.fb.group({
    entry_type: ['manual', [Validators.required]],
    fiscal_period_id: [null as number | null, [Validators.required]],
    entry_date: ['', [Validators.required]],
    // QUI-1112: obligatorio mientras no haya documento origen (nota de contabilidad).
    description: ['', CONCEPT_REQUIRED],
    lines: this.fb.array([
      this.createLineGroup(),
      this.createLineGroup(),
    ]),
  });

  get lines(): FormArray {
    return this.form.get('lines') as FormArray;
  }

  get total_debit(): number {
    return this.lines.controls.reduce((sum, line) => {
      return sum + (Number(line.get('debit_amount')?.value) || 0);
    }, 0);
  }

  get total_credit(): number {
    return this.lines.controls.reduce((sum, line) => {
      return sum + (Number(line.get('credit_amount')?.value) || 0);
    }, 0);
  }

  get difference(): number {
    return Math.abs(this.total_debit - this.total_credit);
  }

  get is_balanced(): boolean {
    return (
      !differsByAtLeastCents(this.total_debit, this.total_credit, 1) &&
      this.total_debit > 0
    );
  }

  constructor() {
    this.open_periods$.pipe(takeUntilDestroyed()).subscribe((periods) => {
      this.fiscal_period_options = periods.map((p) => ({
        value: p.id,
        label: p.name,
      }));
    });

    const actions$ = inject(Actions);
    actions$
      .pipe(ofType(createEntrySuccess), takeUntilDestroyed())
      .subscribe(() => {
        if (!this.is_submitting()) return;
        this.is_submitting.set(false);
        this.onClose();
      });
    actions$
      .pipe(ofType(createEntryFailure), takeUntilDestroyed())
      .subscribe(({ error }) => {
        // Respuesta de una ventana anterior: esta no está guardando nada.
        if (!this.is_submitting()) return;
        this.is_submitting.set(false);
        this.submit_error.set(error);
      });
    // Si la persona sale de la página mientras se guarda, ya no hay ventana
    // que muestre el fallo: se avisa con un mensaje emergente.
    this.destroyRef.onDestroy(() => {
      if (!this.is_submitting()) return;
      actions$
        .pipe(ofType(createEntrySuccess, createEntryFailure), take(1))
        .subscribe((action) => {
          if (action.type === createEntryFailure.type) this.toast.error(action.error);
        });
    });

    const today = toLocalDateString();
    this.form.patchValue({ entry_date: today });

    this.accountingService
      .getSourceDocumentTypes()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => this.source_type_options.set(response.data ?? []),
        error: () => this.source_type_options.set([]),
      });

    this.source_search$
      .pipe(
        debounceTime(250),
        switchMap((search) => {
          const document_type = this.source_document_type();
          if (!document_type) return of([] as SourceDocumentOption[]);
          return this.accountingService
            .searchSourceDocuments({ document_type, search })
            .pipe(
              map((response) => response.data ?? []),
              catchError(() => of([] as SourceDocumentOption[])),
            );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((documents) => {
        this.source_document_options.set(
          documents.map((d) => ({
            value: d.document_id,
            label: d.display,
            description: [d.third_party_name, d.document_date ? d.document_date.slice(0, 10) : null]
              .filter(Boolean)
              .join(' · ') || undefined,
          })),
        );
      });
  }

  onSourceTypeChange(value: string | number | null): void {
    this.source_document_type.set(value ? String(value) : null);
    this.source_document_id.set(null);
    this.syncConceptValidator();
    this.source_document_options.set([]);
    if (value) this.source_search$.next('');
  }

  onSourceSearch(term: string): void {
    this.source_search$.next(term);
  }

  onSourceDocumentChange(value: string | number | null): void {
    // Solo valores de la lista: el selector no admite texto libre.
    const id = Number(value);
    const known = this.source_document_options().some((o) => o.value === id);
    this.source_document_id.set(known ? id : null);
    this.syncConceptValidator();
  }

  /** QUI-1112: el concepto solo es opcional cuando hay documento origen. */
  private syncConceptValidator(): void {
    const control = this.form.controls.description;
    control.setValidators(this.source_document_id() ? [] : CONCEPT_REQUIRED);
    control.updateValueAndValidity();
  }

  createLineGroup() {
    return this.fb.group({
      account_id: [null as number | null, [Validators.required]],
      description: [''],
      debit_amount: [0],
      credit_amount: [0],
    });
  }

  addLine(): void {
    this.lines.push(this.createLineGroup());
  }

  removeLine(index: number): void {
    if (this.lines.length > 2) {
      this.lines.removeAt(index);
    }
  }

  onDebitChange(index: number): void {
    const line = this.lines.at(index);
    const debit = Number(line.get('debit_amount')?.value) || 0;
    if (debit > 0) {
      line.get('credit_amount')?.setValue(0, { emitEvent: false });
    }
  }

  onCreditChange(index: number): void {
    const line = this.lines.at(index);
    const credit = Number(line.get('credit_amount')?.value) || 0;
    if (credit > 0) {
      line.get('debit_amount')?.setValue(0, { emitEvent: false });
    }
  }

  onSubmit(): void {
    if (this.form.invalid || !this.is_balanced || this.is_submitting()) return;

    this.is_submitting.set(true);
    this.submit_error.set(null);
    const values = this.form.getRawValue();

    const dto: CreateJournalEntryDto = {
      entry_type: values.entry_type!,
      fiscal_period_id: values.fiscal_period_id!,
      entry_date: values.entry_date!,
      description: values.description || undefined,
      ...(this.source_document_type() && this.source_document_id()
        ? {
            source_document_type: this.source_document_type()!,
            source_document_id: this.source_document_id()!,
          }
        : {}),
      lines: values.lines.map((line: any) => ({
        account_id: line.account_id,
        description: line.description || undefined,
        debit_amount: Number(line.debit_amount) || 0,
        credit_amount: Number(line.credit_amount) || 0,
      })),
    };

    this.store.dispatch(createEntry({ entry: dto }));
  }

  onClose(): void {
    if (this.is_submitting()) return;
    this.isOpenChange.emit(false);
    this.submit_error.set(null);
    // Reset form with 2 empty lines
    this.form.reset({
      entry_type: 'manual',
      fiscal_period_id: null,
      entry_date: toLocalDateString(),
      description: '',
    });
    this.source_document_type.set(null);
    this.source_document_id.set(null);
    this.source_document_options.set([]);
    while (this.lines.length > 0) {
      this.lines.removeAt(0);
    }
    this.lines.push(this.createLineGroup());
    this.lines.push(this.createLineGroup());
    // QUI-1112: without a source document the concept is required again.
    this.syncConceptValidator();
  }
}
