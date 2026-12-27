import {
  Component,
  inject,
  signal,
  computed,
  effect,
  input,
  output,
  model,
  DestroyRef,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import {
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { startWith } from 'rxjs/operators';

import {
  AlertBannerComponent,
  ModalComponent,
  ButtonComponent,
  IconComponent,
  InputComponent,
  SelectorComponent,
  ToggleComponent,
  ToastService,
} from '../../../../../shared/components';
import type { SelectorOption } from '../../../../../shared/components';
import { AccountCodeSelectComponent } from '../../products/components/account-code-select.component';
import { extractApiErrorMessage } from '../../../../../core/utils';
import { WithholdingTaxService } from '../services/withholding-tax.service';
import {
  WithholdingConcept,
  CreateConceptDto,
} from '../interfaces/withholding.interface';
import {
  formatCivilDate,
  formatFraction,
  formatUvt,
} from '../../../../../shared/official-fiscal/official-fiscal.model';
import { withholdingAccountPrefixesFor } from '../../../../../shared/utils/account-prefixes';
import { AccountMappingDefaultsService } from '../../../../../shared/services/account-mapping-defaults.service';
import {
  defaultAccountProblemFor,
  inheritedHintFor,
  withholdingMappingKeyFor,
} from '../../../../../shared/utils/account-mapping-defaults.util';

interface ConceptFormControls {
  code: FormControl<string>;
  name: FormControl<string>;
  rate: FormControl<number | null>;
  min_uvt_threshold: FormControl<number | null>;
  withholding_type: FormControl<'retefuente' | 'reteiva' | 'reteica'>;
  applies_to: FormControl<string>;
  supplier_type_filter: FormControl<
    'any' | 'gran_contribuyente' | 'regimen_simple' | 'persona_natural'
  >;
  account_code: FormControl<string | null>;
  is_active: FormControl<boolean>;
}

@Component({
  selector: 'app-withholding-concept-form-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    AlertBannerComponent,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    InputComponent,
    SelectorComponent,
    ToggleComponent,
    AccountCodeSelectComponent,
  ],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      (cancel)="onCancel()"
      size="md"
      [title]="
        concept() ? 'Editar Concepto de Retención' : 'Nuevo Concepto de Retención'
      "
    >
      <form [formGroup]="form" class="space-y-4">
        @if (concept()?.official; as official) {
          <app-alert-banner variant="info" icon="landmark" heading="Sigue la tabla oficial">
            Hoy aplica {{ officialSummary(official) }}. Los valores de abajo son los tuyos: rigen en
            documentos anteriores al {{ officialSince() }} o si dejas de seguirla desde «Tabla oficial».
          </app-alert-banner>
        }
        <!-- Code + Name -->
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <app-input
            label="Código"
            placeholder="Ej: 365"
            formControlName="code"
            [required]="true"
          ></app-input>
          <app-input
            label="Nombre"
            placeholder="Ej: Compras generales"
            formControlName="name"
            [required]="true"
          ></app-input>
        </div>

        <!-- Withholding type + Applies to -->
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <app-selector
            label="Tipo de Retención"
            [options]="withholdingTypeOptions"
            formControlName="withholding_type"
            [required]="true"
          ></app-selector>
          <app-selector
            label="Aplica a"
            placeholder="Seleccionar..."
            [options]="appliesToOptions"
            formControlName="applies_to"
            [required]="true"
          ></app-selector>
        </div>

        <!-- Rate + Min UVT -->
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <app-input
            label="Tasa (%)"
            type="number"
            placeholder="Ej: 2.5"
            helperText="Porcentaje. Internamente se guarda como fracción (2.5% → 0.025)."
            formControlName="rate"
            [required]="true"
          ></app-input>
          <app-input
            label="Umbral mínimo (UVT)"
            type="number"
            placeholder="0"
            formControlName="min_uvt_threshold"
          ></app-input>
        </div>

        <!-- Supplier type filter + Account code -->
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <app-selector
            label="Tipo de tercero al que aplica"
            [options]="supplierTypeOptions"
            formControlName="supplier_type_filter"
          ></app-selector>
          <div>
            <app-account-code-select
              formControlName="account_code"
              [inheritedAccount]="defaultAccount()"
              label="Cuenta contable (opcional)"
              placeholder="Por defecto (mapeo)"
              ariaLabel="Cuenta contable de la retención del concepto"
              [allowedPrefixes]="withholdingAccountPrefixes()"
              helperText="Subcuenta de retenciones por pagar del tipo elegido; vacía, una retefuente usa la subcuenta de su tipo de operación si tu plan la tiene con ese significado y, si no, la de Mapeos."
            ></app-account-code-select>
            @if (defaultAccountProblem(); as problem) {
              <p class="mt-1 text-xs text-error" role="alert">{{ problem }}</p>
            }
          </div>
        </div>

        <!-- Active -->
        @if (concept()) {
          <div class="flex items-center gap-3 pt-1">
            <app-toggle formControlName="is_active" label="Activo"></app-toggle>
            <span class="text-xs text-text-muted">
              Desactivar oculta el concepto sin eliminarlo.
            </span>
          </div>
        }
      </form>

      <div
        slot="footer"
        class="flex justify-end gap-3 pt-4 border-t border-border mt-4"
      >
        <app-button variant="outline" (clicked)="onCancel()">Cancelar</app-button>
        <app-button
          variant="primary"
          (clicked)="onSave()"
          [disabled]="!canSave()"
          [loading]="saving()"
        >
          <app-icon name="save" [size]="16" slot="icon"></app-icon>
          {{ concept() ? 'Guardar Cambios' : 'Crear Concepto' }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class WithholdingConceptFormModalComponent {
  private destroyRef = inject(DestroyRef);
  private service = inject(WithholdingTaxService);
  private toast = inject(ToastService);

  /** Two-way modal visibility. */
  readonly isOpen = model<boolean>(false);
  /** Concept being edited; `null` means create mode. */
  readonly concept = input<WithholdingConcept | null>(null);
  /** Emitted after a successful create/update so the parent can refresh. */
  readonly saved = output<void>();

  readonly saving = signal(false);

  readonly withholdingTypeOptions: SelectorOption[] = [
    { value: 'retefuente', label: 'Retefuente' },
    { value: 'reteiva', label: 'ReteIVA' },
    { value: 'reteica', label: 'ReteICA' },
  ];

  readonly appliesToOptions: SelectorOption[] = [
    { value: 'purchase', label: 'Compras' },
    { value: 'service', label: 'Servicios' },
    { value: 'rent', label: 'Arrendamientos' },
    { value: 'fees', label: 'Honorarios' },
    { value: 'other', label: 'Otros' },
  ];

  readonly supplierTypeOptions: SelectorOption[] = [
    { value: 'any', label: 'Cualquiera' },
    { value: 'gran_contribuyente', label: 'Gran contribuyente' },
    { value: 'regimen_simple', label: 'Régimen simple' },
    { value: 'persona_natural', label: 'Persona natural' },
  ];

  readonly form = new FormGroup<ConceptFormControls>({
    code: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required],
    }),
    name: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required],
    }),
    rate: new FormControl<number | null>(null, {
      validators: [Validators.required, Validators.min(0), Validators.max(100)],
    }),
    min_uvt_threshold: new FormControl<number | null>(0),
    withholding_type: new FormControl<'retefuente' | 'reteiva' | 'reteica'>(
      'retefuente',
      { nonNullable: true, validators: [Validators.required] },
    ),
    applies_to: new FormControl('purchase', {
      nonNullable: true,
      validators: [Validators.required],
    }),
    supplier_type_filter: new FormControl<
      'any' | 'gran_contribuyente' | 'regimen_simple' | 'persona_natural'
    >('any', { nonNullable: true }),
    account_code: new FormControl<string | null>(null),
    is_active: new FormControl(true, { nonNullable: true }),
  });

  /** Bridge reactive-form validity into a signal (zoneless-safe). */
  private readonly status = toSignal(
    this.form.statusChanges.pipe(startWith(this.form.status)),
    { initialValue: this.form.status },
  );

  readonly canSave = computed(() => this.status() === 'VALID' && !this.saving());

  private readonly withholdingType = toSignal(
    this.form.controls.withholding_type.valueChanges.pipe(
      startWith(this.form.controls.withholding_type.value),
    ),
    { initialValue: this.form.controls.withholding_type.value },
  );

  /**
   * Same branch the backend accepts for the chosen type
   * (`withholdingConceptAccountRule`): retefuente 2365, reteiva 2367,
   * reteica 2368.
   */
  readonly withholdingAccountPrefixes = computed<readonly string[]>(() =>
    withholdingAccountPrefixesFor(this.withholdingType()),
  );

  /** Filas de Mapeos de la tienda: de ahí sale la cuenta por defecto. */
  private readonly mappingRows = toSignal(
    inject(AccountMappingDefaultsService).storeRows(),
    { initialValue: [] },
  );

  /** La cuenta que el motor usa cuando el concepto no tiene la suya, según su tipo. */
  readonly defaultAccount = computed(() =>
    inheritedHintFor(
      this.mappingRows(),
      withholdingMappingKeyFor(this.withholdingType()),
    ),
  );

  /** Aviso cuando esa cuenta no sirve y el asiento irá a la transitoria. */
  readonly defaultAccountProblem = computed(() =>
    defaultAccountProblemFor(
      this.mappingRows(),
      withholdingMappingKeyFor(this.withholdingType()),
    ),
  );

  constructor() {
    // r5 H8 — changing the type leaves no account of another branch behind
    // (the backend would reject it on save): clear it, keep a matching one.
    this.form.controls.withholding_type.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((type) => {
        const account = this.form.controls.account_code.value;
        if (
          account &&
          !withholdingAccountPrefixesFor(type).some((p) => account.startsWith(p))
        ) {
          this.form.controls.account_code.setValue(null);
        }
      });

    // Re-hydrate the form whenever the modal opens or the edited concept changes.
    effect(() => {
      const open = this.isOpen();
      const editing = this.concept();
      if (!open) return;
      this.lockOfficialFields(!!editing?.official_code);

      if (editing) {
        this.form.reset({
          code: editing.code ?? '',
          name: editing.name ?? '',
          rate:
            editing.rate != null ? Number((editing.rate * 100).toFixed(4)) : null,
          min_uvt_threshold: editing.min_uvt_threshold ?? 0,
          withholding_type: editing.withholding_type ?? 'retefuente',
          applies_to: editing.applies_to ?? 'purchase',
          supplier_type_filter:
            (editing.supplier_type_filter as ConceptFormControls['supplier_type_filter']['value']) ??
            'any',
          account_code: editing.account_code ?? null,
          is_active: editing.is_active ?? true,
        });
      } else {
        this.resetForm();
      }
    });
  }

  /** Lo que fija la tabla oficial no se edita aquí mientras el concepto la siga. */
  private lockOfficialFields(locked: boolean): void {
    for (const key of ['rate', 'min_uvt_threshold', 'withholding_type', 'applies_to', 'supplier_type_filter'] as const) {
      const control = this.form.controls[key];
      if (locked) control.disable({ emitEvent: false });
      else control.enable({ emitEvent: false });
    }
  }

  officialSummary(official: NonNullable<WithholdingConcept['official']>): string {
    const base = official.min_uvt_threshold > 0 ? ` desde ${formatUvt(official.min_uvt_threshold)}` : '';
    return `${formatFraction(official.rate)}${base} (${official.name})`;
  }

  officialSince(): string {
    return formatCivilDate(this.concept()?.official_since);
  }

  onSave(): void {
    if (this.form.invalid || this.saving()) {
      this.form.markAllAsTouched();
      return;
    }

    this.saving.set(true);
    const raw = this.form.getRawValue();

    // Build DTO. `is_active` is sent on edit so the "Activo" switch saves.
    // Rate is sent as a fraction (2.5% → 0.025).
    const dto: CreateConceptDto & { is_active?: boolean } = {
      code: raw.code.trim(),
      name: raw.name.trim(),
      rate: Number(((raw.rate ?? 0) / 100).toFixed(6)),
      min_uvt_threshold: Number(raw.min_uvt_threshold ?? 0),
      applies_to: raw.applies_to,
      supplier_type_filter: raw.supplier_type_filter,
      withholding_type: raw.withholding_type,
    };
    if (this.concept()) {
      dto.is_active = raw.is_active;
    }
    // Clearing the account on edit sends null so the concept goes back to
    // the default mapping; on create an empty account is simply omitted.
    const editing = this.concept();
    const accountCode = (raw.account_code ?? '').trim();
    if (accountCode || editing?.account_code) {
      dto.account_code = accountCode || null;
    }

    const request$ = editing
      ? this.service.updateConcept(editing.id, dto)
      : this.service.createConcept(dto);

    request$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res: { data?: { account_notice?: string }; account_notice?: string } | null) => {
        this.toast.success(
          editing ? 'Concepto actualizado' : 'Concepto creado exitosamente',
        );
        // The concept was saved; the account notice is informative only
        // (the system account does not fit this plan: the mapping is used).
        const notice: string | undefined =
          res?.data?.account_notice ?? res?.account_notice;
        if (notice) this.toast.warning(notice);
        this.saving.set(false);
        this.saved.emit();
        this.close();
      },
      error: (err: unknown) => {
        this.saving.set(false);
        this.toast.error(
          extractApiErrorMessage(err) ||
            'No se pudo guardar el concepto de retención',
        );
      },
    });
  }

  onCancel(): void {
    this.close();
  }

  private close(): void {
    this.isOpen.set(false);
  }

  private resetForm(): void {
    this.form.reset({
      code: '',
      name: '',
      rate: null,
      min_uvt_threshold: 0,
      withholding_type: 'retefuente',
      applies_to: 'purchase',
      supplier_type_filter: 'any',
      account_code: null,
      is_active: true,
    });
  }
}
