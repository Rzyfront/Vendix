import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
} from '@angular/core';
import { takeUntilDestroyed, toObservable, toSignal } from '@angular/core/rxjs-interop';
import {
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { catchError, map, of, switchMap } from 'rxjs';
import { startWith } from 'rxjs/operators';

import {
  AlertBannerComponent,
  ButtonComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  SelectorOption,
  SettingToggleComponent,
} from '../../../../../../../shared/components/index';

import {
  OrgCreateConceptDto,
  OrgWithholdingConcept,
} from '../interfaces/org-withholding.interface';
import { AccountCodeSelectComponent } from '../../../../../store/products/components/account-code-select.component';
import {
  APPLIES_TO_OPTIONS,
  formatCivilDate,
  formatFraction,
  formatUvt,
} from '../../../../../../../shared/official-fiscal/official-fiscal.model';
import { cachedAccountMappingRead } from '../../../../../../../shared/utils/account-mapping-cache';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { withholdingAccountPrefixesFor } from '../../../../../../../shared/utils/account-prefixes';
import { OrgAccountingService } from '../../../services/org-accounting.service';
import {
  defaultAccountProblemFor,
  inheritedHintFor,
  withholdingMappingKeyFor,
} from '../../../../../../../shared/utils/account-mapping-defaults.util';

type WithholdingType = 'retefuente' | 'reteiva' | 'reteica';
type SupplierTypeFilter =
  | 'any'
  | 'gran_contribuyente'
  | 'regimen_simple'
  | 'persona_natural';

interface ConceptFormControls {
  code: FormControl<string>;
  name: FormControl<string>;
  rate_pct: FormControl<number | null>;
  min_uvt_threshold: FormControl<number | null>;
  withholding_type: FormControl<WithholdingType>;
  supplier_type_filter: FormControl<SupplierTypeFilter>;
  applies_to: FormControl<string>;
  account_code: FormControl<string | null>;
  is_active: FormControl<boolean>;
}

/**
 * ORG_ADMIN — Withholding concept create/edit modal.
 *
 * Mirrors the org supplier modal pattern (`app-modal` wrapper + Reactive Form +
 * shared `app-selector`/`app-setting-toggle`). Exposes the fiscal-typing fields
 * the backend DTO accepts (Bloque B):
 *   - `withholding_type` (retefuente | reteiva | reteica)
 *   - `supplier_type_filter` (any | gran_contribuyente | regimen_simple | persona_natural)
 *   - `account_code` (optional; r8 H13: same filtered PUC selector as the
 *     store modal, and clearing it sends null so the concept goes back to the
 *     default mapping)
 *
 * `rate` is stored as a fraction (0-1) on the backend; the form shows a
 * percentage and converts on patch/submit, consistent with the list display.
 */
@Component({
  selector: 'app-org-withholding-concept-form-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    AlertBannerComponent,
    ModalComponent,
    ButtonComponent,
    InputComponent,
    SelectorComponent,
    SettingToggleComponent,
    AccountCodeSelectComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onCancel()"
      [size]="'md'"
      [title]="concept() ? 'Editar Concepto' : 'Nuevo Concepto'"
      subtitle="Configura el concepto de retención y su tipificación fiscal"
    >
      <form [formGroup]="form" (ngSubmit)="onSubmit()">
        <div class="space-y-4 max-h-[70vh] overflow-y-auto px-1">
          @if (concept()?.official; as official) {
            <app-alert-banner variant="info" icon="landmark" heading="Sigue la tabla oficial">
              Hoy aplica {{ officialSummary(official) }}. Los valores de abajo son los tuyos: rigen en
              documentos anteriores al {{ officialSince() }} o si dejas de seguirla desde «Tabla oficial».
            </app-alert-banner>
          }
          <!-- Identification -->
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
            <app-input
              label="Código *"
              formControlName="code"
              placeholder="Ej: 365"
              [error]="getError('code')"
            ></app-input>
            <app-input
              label="Nombre *"
              formControlName="name"
              placeholder="Ej: Compras generales"
              [error]="getError('name')"
            ></app-input>
          </div>

          <!-- Rate + threshold -->
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
            <app-input
              label="Tasa % *"
              formControlName="rate_pct"
              type="number"
              placeholder="Ej: 2.5"
              [error]="getError('rate_pct')"
            ></app-input>
            <app-input
              label="Umbral UVT"
              formControlName="min_uvt_threshold"
              type="number"
              placeholder="Ej: 27"
            ></app-input>
          </div>

          <!-- Fiscal typing -->
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
            <app-selector
              label="Tipo de Retención *"
              formControlName="withholding_type"
              [options]="withholdingTypeOptions"
              placeholder="Seleccionar"
            ></app-selector>
            <app-selector
              label="Tipo de tercero al que aplica"
              formControlName="supplier_type_filter"
              [options]="supplierTypeFilterOptions"
              placeholder="Seleccionar"
            ></app-selector>
          </div>

          <!-- Operation (applies_to) + PUC -->
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
            <app-selector
              label="Aplica a *"
              formControlName="applies_to"
              [options]="appliesToOptions"
              placeholder="Seleccionar"
            ></app-selector>
            <div>
            <app-account-code-select
              formControlName="account_code"
              scope="organization"
              [storeId]="storeIdNumber()"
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

          <!-- Active Toggle -->
          <app-setting-toggle
            formControlName="is_active"
            label="Concepto activo"
            description="Desactiva para ocultar este concepto de los cálculos"
          ></app-setting-toggle>
        </div>
      </form>

      <!-- Footer -->
      <div slot="footer">
        <div
          class="flex items-center justify-end gap-3 p-3 bg-[var(--color-surface-secondary)] rounded-b-xl border-t border-border"
        >
          <app-button variant="outline" type="button" (clicked)="onCancel()">
            Cancelar
          </app-button>
          <app-button
            variant="primary"
            type="button"
            [loading]="isSubmitting()"
            [disabled]="form.invalid || isSubmitting()"
            (clicked)="onSubmit()"
          >
            {{ concept() ? 'Guardar Cambios' : 'Crear Concepto' }}
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class OrgWithholdingConceptFormModalComponent {
  private readonly accounting = inject(OrgAccountingService);
  private readonly auth = inject(AuthFacade);

  readonly isOpen = input(false);
  readonly concept = input<OrgWithholdingConcept | null>(null);
  readonly isSubmitting = input(false);
  /**
   * Tienda activa del shell (`?store_id=`). Con contabilidad por tienda, las
   * cuentas a ofrecer son las del plan de esa tienda, no las de la organización.
   */
  readonly storeId = input<string | number | null>(null);
  readonly storeIdNumber = computed<number | null>(() => {
    const n = Number(this.storeId());
    return Number.isFinite(n) && n > 0 ? n : null;
  });

  readonly isOpenChange = output<boolean>();
  readonly cancel = output<void>();
  readonly save = output<OrgCreateConceptDto>();

  readonly withholdingTypeOptions: SelectorOption[] = [
    { value: 'retefuente', label: 'Retefuente' },
    { value: 'reteiva', label: 'ReteIVA' },
    { value: 'reteica', label: 'ReteICA' },
  ];

  /** QUI-1417: the operations the backend accepts, named as in the store. */
  readonly appliesToOptions: SelectorOption[] = APPLIES_TO_OPTIONS;

  readonly supplierTypeFilterOptions: SelectorOption[] = [
    { value: 'any', label: 'Cualquiera' },
    { value: 'gran_contribuyente', label: 'Gran Contribuyente' },
    { value: 'regimen_simple', label: 'Régimen Simple' },
    { value: 'persona_natural', label: 'Persona Natural' },
  ];

  private readonly destroyRef = inject(DestroyRef);

  readonly form = new FormGroup<ConceptFormControls>({
    code: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required, Validators.maxLength(50)],
    }),
    name: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required, Validators.maxLength(200)],
    }),
    rate_pct: new FormControl<number | null>(null, {
      validators: [Validators.required, Validators.min(0), Validators.max(100)],
    }),
    min_uvt_threshold: new FormControl<number | null>(null),
    withholding_type: new FormControl<WithholdingType>('retefuente', {
      nonNullable: true,
      validators: [Validators.required],
    }),
    supplier_type_filter: new FormControl<SupplierTypeFilter>('any', {
      nonNullable: true,
    }),
    applies_to: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required],
    }),
    account_code: new FormControl<string | null>(null),
    is_active: new FormControl(true, { nonNullable: true }),
  });

  private readonly withholdingType = toSignal(
    this.form.controls['withholding_type'].valueChanges.pipe(
      startWith(this.form.controls['withholding_type'].value),
    ),
    { initialValue: this.form.controls['withholding_type'].value },
  );

  /** Same branch the backend accepts for the type (2365 / 2367 / 2368). */
  readonly withholdingAccountPrefixes = computed<readonly string[]>(() =>
    withholdingAccountPrefixesFor(this.withholdingType()),
  );

  /** L46 — filas de Mapeos de la tienda activa (o de la organización sin tienda). */
  private readonly mappingRows = toSignal(
    toObservable(this.storeIdNumber).pipe(
      switchMap((storeId) =>
        cachedAccountMappingRead(this.mappingRowsKey(storeId), () =>
          this.accounting
            .getAccountMappings(storeId ? { store_id: storeId } : undefined)
            .pipe(map((res) => (Array.isArray(res?.data) ? res.data : []))),
        ).pipe(catchError(() => of([]))),
      ),
    ),
    { initialValue: [] },
  );

  /** La cuenta que el motor usa cuando el concepto no tiene la suya, según su tipo. */
  readonly defaultAccount = computed(() =>
    inheritedHintFor(
      this.mappingRows(),
      withholdingMappingKeyFor(this.withholdingType()),
    ),
  );

  readonly defaultAccountProblem = computed(() =>
    defaultAccountProblemFor(
      this.mappingRows(),
      withholdingMappingKeyFor(this.withholdingType()),
    ),
  );

  /** Sin organización conocida no se cachea. */
  private mappingRowsKey(storeId: number | null): string | null {
    const organizationId = this.auth.userOrganization()?.id;
    return organizationId == null
      ? null
      : `organization:${organizationId}:${storeId ?? 'all'}:rows`;
  }

  constructor() {
    // Changing the type leaves no account of another branch behind.
    this.form.controls['withholding_type'].valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((type) => {
        const account: string | null = this.form.controls['account_code'].value;
        if (
          account &&
          !withholdingAccountPrefixesFor(type).some((p) => account.startsWith(p))
        ) {
          this.form.controls['account_code'].setValue(null);
        }
      });

    effect(() => {
      const concept = this.concept();
      const open = this.isOpen();
      this.lockOfficialFields(!!concept?.official_code);
      if (concept) {
        this.patchForm(concept);
      } else if (open && !concept) {
        this.form.reset({
          code: '',
          name: '',
          rate_pct: null,
          min_uvt_threshold: null,
          withholding_type: 'retefuente',
          supplier_type_filter: 'any',
          applies_to: '',
          account_code: null,
          is_active: true,
        });
      }
    });
  }

  private patchForm(concept: OrgWithholdingConcept): void {
    this.form.patchValue(
      {
        code: concept.code ?? '',
        name: concept.name ?? '',
        rate_pct:
          concept.rate === null || concept.rate === undefined
            ? null
            : Number((Number(concept.rate) * 100).toFixed(4)),
        min_uvt_threshold: concept.min_uvt_threshold ?? null,
        withholding_type: (concept.withholding_type ?? 'retefuente') as WithholdingType,
        supplier_type_filter: (concept.supplier_type_filter ?? 'any') as SupplierTypeFilter,
        applies_to: concept.applies_to ?? '',
        account_code: concept.account_code ?? null,
        is_active: concept.is_active ?? true,
      },
      { emitEvent: false },
    );
  }

  /** Lo que fija la tabla oficial no se edita aquí mientras el concepto la siga. */
  private lockOfficialFields(locked: boolean): void {
    for (const key of ['rate_pct', 'min_uvt_threshold', 'withholding_type', 'applies_to', 'supplier_type_filter'] as const) {
      const control = this.form.controls[key];
      if (locked) control.disable({ emitEvent: false });
      else control.enable({ emitEvent: false });
    }
  }

  officialSummary(official: NonNullable<OrgWithholdingConcept['official']>): string {
    const base = official.min_uvt_threshold > 0 ? ` desde ${formatUvt(official.min_uvt_threshold)}` : '';
    return `${formatFraction(official.rate)}${base} (${official.name})`;
  }

  officialSince(): string {
    return formatCivilDate(this.concept()?.official_since);
  }

  getError(field: string): string {
    const control = this.form.get(field);
    if (control?.touched && control?.errors) {
      if (control.errors['required']) return 'Este campo es requerido';
      if (control.errors['maxlength']) return 'Texto demasiado largo';
      if (control.errors['min']) return 'Debe ser mayor o igual a 0';
      if (control.errors['max']) return 'No puede superar 100';
    }
    return '';
  }

  onCancel(): void {
    this.cancel.emit();
  }

  onSubmit(): void {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }
    const raw = this.form.getRawValue();

    const payload: OrgCreateConceptDto = {
      code: String(raw.code).trim(),
      name: String(raw.name).trim(),
      rate: Number(raw.rate_pct) / 100,
      min_uvt_threshold:
        raw.min_uvt_threshold === null
          ? 0
          : Number(raw.min_uvt_threshold),
      applies_to: raw.applies_to,
      supplier_type_filter: raw.supplier_type_filter || 'any',
      withholding_type: raw.withholding_type || 'retefuente',
      is_active: !!raw.is_active,
    };
    // r8 H13: clearing the account on edit sends null (back to the default
    // mapping); on create an empty account is simply omitted.
    const account_code = raw.account_code ? String(raw.account_code).trim() : '';
    if (account_code || this.concept()?.account_code) {
      payload.account_code = account_code || null;
    }

    this.save.emit(payload);
  }
}
