import {
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import {
  FormArray,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  ValidatorFn,
  Validators,
} from '@angular/forms';
import {
  AlertBannerComponent,
  ButtonComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  TextareaComponent,
  ToastService,
  ToggleComponent,
} from '../../../../../shared/components/index';
import { ApiErrorService } from '../../../../../core/services/api-error.service';
import {
  APPLIES_TO_OPTIONS,
  OfficialFiscalKind,
  OfficialProductCategoryData,
  OfficialSalaryTableData,
  OfficialTaxRateData,
  OfficialWithholdingData,
  SUPPLIER_TYPE_OPTIONS,
  TaxTreatment,
  colombiaToday,
  formatCivilDate,
  percentToFraction,
} from '../../../../../shared/official-fiscal/official-fiscal.model';
import {
  OfficialFiscalAdminService,
  OfficialVersion,
  SaveOfficialVersion,
} from '../official-fiscal.service';

/** create = dato nuevo · version = otra vigencia del mismo dato · edit = corregir. */
export interface OfficialVersionFormRequest {
  mode: 'create' | 'version' | 'edit';
  kind: OfficialFiscalKind;
  source: OfficialVersion | null;
}

const SALARY_TABLE_CODE = 'ART_383';

/**
 * `app-input` muestra vacío un 0 numérico, así que los números viajan como
 * texto; vacío es `null` (dato faltante), nunca 0.
 */
const toText = (value: number | null | undefined): string =>
  value === null || value === undefined ? '' : String(value);
const toPercentText = (value: number | null | undefined): string =>
  value === null || value === undefined
    ? ''
    : String(Number((value * 100).toFixed(4)));
const toNumber = (value: unknown): number | null => {
  const text = String(value ?? '').trim();
  return text === '' ? null : Number(text);
};
const toFraction = (value: unknown): number | null => {
  const percent = toNumber(value);
  return percent === null ? null : percentToFraction(percent);
};

type BracketGroup = FormGroup<{
  to_uvt: FormControl<string>;
  rate: FormControl<string>;
  add_uvt: FormControl<string>;
}>;

/** QUI-1208 — alta, nueva versión y corrección de un dato oficial. */
@Component({
  selector: 'app-official-version-form-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    AlertBannerComponent,
    ButtonComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    SelectorComponent,
    TextareaComponent,
    ToggleComponent,
  ],
  template: `
    <app-modal
      [isOpen]="true"
      (isOpenChange)="closed.emit()"
      size="lg"
      [title]="title()"
      subtitle="Se guarda como borrador: nadie lo usa hasta que lo actives"
    >
      <form [formGroup]="form" class="grid grid-cols-1 md:grid-cols-2 gap-4">
        <app-input
          label="Nombre"
          formControlName="name"
          [control]="form.controls.name"
          [required]="true"
          [maxlength]="150"
        ></app-input>
        @if (request().mode === 'create' && request().kind !== 'salary_table') {
          <app-input
            label="Código"
            placeholder="Ej: COMPRAS"
            helperText="Identifica el dato en todas sus versiones. Sin espacios ni tildes."
            formControlName="code"
            [control]="form.controls.code"
            [required]="true"
            [maxlength]="30"
          ></app-input>
        }
        <app-input
          label="Rige desde"
          type="date"
          formControlName="effective_from"
          [control]="form.controls.effective_from"
          [required]="true"
          helperText="Hora de Colombia. Los documentos de fechas anteriores conservan su regla."
        ></app-input>

        @switch (request().kind) {
          @case ('withholding') {
            <app-selector label="Retención" formControlName="withholding_type" [options]="withholdingTypes"></app-selector>
            <app-selector label="Operación" formControlName="applies_to" [options]="appliesTo"></app-selector>
            <app-selector label="Proveedor" formControlName="supplier_type_filter" [options]="supplierTypes"></app-selector>
            <app-input label="Tarifa (%)" type="number" step="any" placeholder="Ej: 2.5" formControlName="rate" [required]="true"></app-input>
            <app-input
              label="Base mínima (UVT)"
              type="number"
              step="any"
              formControlName="min_uvt_threshold"
              helperText="Escribe 0 si aplica desde el primer peso."
              [required]="true"
            ></app-input>
          }
          @case ('tax_rate') {
            <app-selector label="Impuesto" formControlName="tax_type" [options]="taxTypes"></app-selector>
            @if (value().tax_type === 'iva') {
              <app-selector
                label="Tratamiento"
                formControlName="treatment"
                [options]="treatments"
                helpText="Exento es IVA con tarifa 0 %. Excluido no causa IVA. No son lo mismo."
              ></app-selector>
            }
            @if (isTaxed()) {
              <app-input
                label="Tarifa (%)"
                type="number"
                step="any"
                formControlName="rate"
                [helperText]="value().tax_type === 'iva' ? '' : 'Déjala vacía si se cobra en pesos por unidad y explícalo abajo.'"
              ></app-input>
            }
            <app-textarea class="md:col-span-2" label="Explicación" [rows]="2" formControlName="detail"></app-textarea>
          }
          @case ('product_category') {
            <app-selector
              label="Impuesto que se propone"
              formControlName="tax_rate_code"
              [options]="taxRateOptions()"
              placeholder="Elige la tarifa oficial"
            ></app-selector>
            <app-textarea
              label="Ejemplos"
              [rows]="2"
              formControlName="examples"
              helperText="Separados por coma. Ayudan a encontrar la categoría."
            ></app-textarea>
            <app-textarea
              class="md:col-span-2"
              label="Condición que debe revisar la tienda"
              [rows]="2"
              formControlName="condition"
            ></app-textarea>
          }
          @case ('salary_table') {
            <fieldset class="md:col-span-2 flex flex-col gap-3" formArrayName="brackets">
              <legend class="text-sm font-medium text-text-primary mb-2">Rangos de ingreso mensual en UVT</legend>
              @for (row of brackets.controls; track row; let i = $index, last = $last) {
                <div [formGroupName]="i" class="grid grid-cols-2 md:grid-cols-4 gap-3 items-end rounded-2xl border border-border p-3">
                  <p class="text-sm text-text-secondary col-span-2 md:col-span-1 md:pb-3">
                    Más de {{ startOf(i) }} UVT
                  </p>
                  @if (last) {
                    <p class="text-sm text-text-secondary pb-3">En adelante</p>
                  } @else {
                    <app-input label="Hasta (UVT)" type="number" step="any" formControlName="to_uvt"></app-input>
                  }
                  <app-input label="Tarifa (%)" type="number" step="any" formControlName="rate"></app-input>
                  <app-input label="Más (UVT)" type="number" step="any" formControlName="add_uvt"></app-input>
                </div>
              }
              <div class="flex gap-2">
                <app-button variant="outline" size="sm" (clicked)="addBracket()">
                  <app-icon name="plus" [size]="16" slot="icon"></app-icon>
                  Agregar rango
                </app-button>
                @if (brackets.length > 1) {
                  <app-button variant="ghost" size="sm" (clicked)="removeLastBracket()">Quitar el último</app-button>
                }
              </div>
            </fieldset>
          }
        }

        <app-input
          label="Norma"
          placeholder="Ej: Decreto 572 de 2025, art. 2"
          formControlName="source_ref"
          [maxlength]="255"
          helperText="Obligatoria para activar."
        ></app-input>
        <app-input
          label="Enlace oficial"
          type="url"
          placeholder="https://normograma.dian.gov.co/…"
          formControlName="source_url"
          [control]="form.controls.source_url"
          [maxlength]="500"
          helperText="Obligatorio para activar. Usa la página de la DIAN o del Estatuto."
        ></app-input>
        <app-textarea class="md:col-span-2" label="Notas internas" [rows]="2" formControlName="notes"></app-textarea>
        <app-toggle
          class="md:col-span-2"
          formControlName="needs_review"
          label="Falta validarlo con el contador"
        ></app-toggle>
      </form>

      @if (startsInPast()) {
        <app-alert-banner class="block mt-4" variant="warning" icon="alert-triangle" heading="La fecha ya pasó">
          Al activarla, regirá desde el {{ startDate() }} en los cálculos nuevos. Los documentos ya calculados no cambian.
        </app-alert-banner>
      }
      @if (request().mode === 'edit' && request().source?.state === 'scheduled') {
        <app-alert-banner class="block mt-4" variant="info" icon="info" heading="Vuelve a borrador">
          Al guardar tendrás que activarla de nuevo.
        </app-alert-banner>
      }

      <div slot="footer" class="flex justify-end gap-3">
        <app-button variant="outline" (clicked)="closed.emit()">Cancelar</app-button>
        <app-button
          variant="primary"
          [disabled]="status() !== 'VALID' || saving()"
          [loading]="saving()"
          (clicked)="save()"
        >Guardar borrador</app-button>
      </div>
    </app-modal>
  `,
})
export class OfficialVersionFormModalComponent implements OnInit {
  private readonly api = inject(OfficialFiscalAdminService);
  private readonly errors = inject(ApiErrorService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly request = input.required<OfficialVersionFormRequest>();
  /** Todas las versiones: de aquí salen las tarifas que una categoría propone. */
  readonly versions = input<OfficialVersion[]>([]);
  readonly saved = output<void>();
  readonly closed = output<void>();

  readonly saving = signal(false);

  readonly appliesTo = APPLIES_TO_OPTIONS;
  readonly supplierTypes = SUPPLIER_TYPE_OPTIONS;
  readonly withholdingTypes = [
    { value: 'retefuente', label: 'Retención en la fuente' },
    { value: 'reteiva', label: 'ReteIVA' },
  ];
  readonly taxTypes = [
    { value: 'iva', label: 'IVA' },
    { value: 'inc', label: 'Impuesto al consumo' },
    { value: 'ibua', label: 'Bebidas azucaradas (IBUA)' },
    { value: 'icui', label: 'Ultraprocesados (ICUI)' },
  ];
  readonly treatments = [
    { value: 'gravado', label: 'Gravado' },
    { value: 'exento', label: 'Exento (tarifa 0 %)' },
    { value: 'excluido', label: 'Excluido (no causa IVA)' },
  ];

  readonly brackets = new FormArray<BracketGroup>([]);
  readonly form = new FormGroup({
    name: this.text('', Validators.required, Validators.minLength(3)),
    code: this.text('', Validators.required, Validators.pattern(/^[A-Za-z0-9_]{2,30}$/)),
    effective_from: this.text('', Validators.required),
    source_ref: this.text(),
    source_url: this.text('', Validators.pattern(/^https?:\/\/\S+$/)),
    notes: this.text(),
    needs_review: new FormControl(false, { nonNullable: true }),
    withholding_type: this.text('retefuente'),
    applies_to: this.text('purchase'),
    supplier_type_filter: this.text('any'),
    rate: this.text(),
    min_uvt_threshold: this.text(),
    tax_type: this.text('iva'),
    treatment: this.text('gravado'),
    detail: this.text(),
    tax_rate_code: this.text(),
    examples: this.text(),
    condition: this.text(),
    brackets: this.brackets,
  });
  readonly status = toSignal(this.form.statusChanges, {
    initialValue: this.form.status,
  });
  readonly value = toSignal(this.form.valueChanges, {
    initialValue: this.form.value,
  });

  readonly title = computed(() => {
    const { mode, source } = this.request();
    if (mode === 'create') return 'Nuevo dato oficial';
    return mode === 'edit'
      ? `Editar ${source?.name ?? ''}`
      : `Nueva versión de ${source?.name ?? ''}`;
  });
  readonly isTaxed = computed(
    () => this.value().tax_type !== 'iva' || this.value().treatment === 'gravado',
  );
  readonly startsInPast = computed(() => {
    const date = this.value().effective_from;
    return !!date && date <= colombiaToday();
  });
  readonly startDate = computed(() => formatCivilDate(this.value().effective_from));
  readonly taxRateOptions = computed(() => {
    const options = new Map<string, string>();
    for (const version of this.versions()) {
      if (version.kind === 'tax_rate' && !options.has(version.code)) {
        options.set(version.code, version.name);
      }
    }
    return [...options].map(([value, label]) => ({ value, label }));
  });

  ngOnInit(): void {
    const { mode, kind, source } = this.request();
    if (kind === 'salary_table') this.addBracket();
    if (source) this.fill(source, mode);
    else if (kind === 'salary_table') {
      this.form.patchValue({ code: SALARY_TABLE_CODE });
    }
  }

  /** Límite inferior de un rango: donde termina el anterior. */
  startOf(index: number): string {
    if (index === 0) return '0';
    return this.value().brackets?.[index - 1]?.to_uvt || '—';
  }

  addBracket(): void {
    this.brackets.push(
      new FormGroup({
        to_uvt: this.text(),
        rate: this.text(),
        add_uvt: this.text(),
      }),
    );
  }

  removeLastBracket(): void {
    this.brackets.removeAt(this.brackets.length - 1);
  }

  save(): void {
    if (this.form.invalid || this.saving()) return;
    const { mode, kind, source } = this.request();
    const raw = this.form.getRawValue();
    const dto: SaveOfficialVersion = {
      kind,
      code: raw.code.trim().toUpperCase(),
      name: raw.name.trim(),
      data: this.buildData(),
      effective_from: raw.effective_from,
      source_ref: raw.source_ref.trim(),
      source_url: raw.source_url.trim() || null,
      notes: raw.notes.trim(),
      needs_review: raw.needs_review,
    };
    this.saving.set(true);
    (mode === 'edit' && source
      ? this.api.updateVersion(source.id, dto)
      : this.api.createVersion(dto)
    )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.saving.set(false);
          this.toast.success('Borrador guardado. Actívalo cuando esté validado.');
          this.saved.emit();
        },
        error: (err) => {
          this.saving.set(false);
          this.toast.error(this.errors.humanize(err, 'No se pudo guardar.'));
        },
      });
  }

  private buildData(): unknown {
    const raw = this.form.getRawValue();
    switch (this.request().kind) {
      case 'withholding':
        return {
          rate: toFraction(raw.rate),
          min_uvt_threshold: toNumber(raw.min_uvt_threshold),
          withholding_type: raw.withholding_type,
          applies_to: raw.applies_to,
          supplier_type_filter: raw.supplier_type_filter,
        };
      case 'tax_rate': {
        const treatment: TaxTreatment =
          raw.tax_type === 'iva' ? (raw.treatment as TaxTreatment) : 'gravado';
        const rate =
          treatment === 'gravado'
            ? toFraction(raw.rate)
            : treatment === 'exento'
              ? 0
              : null;
        return { tax_type: raw.tax_type, treatment, rate, detail: raw.detail.trim() || null };
      }
      case 'product_category':
        return {
          tax_rate_code: raw.tax_rate_code,
          examples: raw.examples
            .split(/[,\n]/)
            .map((item) => item.trim())
            .filter(Boolean),
          condition: raw.condition.trim() || null,
        };
      case 'salary_table': {
        const rows = raw.brackets;
        return {
          brackets: rows.map((row, index) => ({
            from_uvt: index === 0 ? 0 : toNumber(rows[index - 1].to_uvt),
            to_uvt: index === rows.length - 1 ? null : toNumber(row.to_uvt),
            marginal_rate: toFraction(row.rate),
            add_uvt: toNumber(row.add_uvt),
          })),
        };
      }
    }
  }

  private fill(source: OfficialVersion, mode: OfficialVersionFormRequest['mode']): void {
    this.form.patchValue({
      name: source.name,
      code: source.code,
      // Una vigencia nueva trae su propia fecha y su propia norma: copiar las
      // de la anterior dejaría un valor nuevo respaldado por una ley vieja.
      ...(mode === 'edit'
        ? {
            effective_from: source.effective_from,
            source_ref: source.source_ref ?? '',
            source_url: source.source_url ?? '',
            notes: source.notes ?? '',
            needs_review: source.needs_review,
          }
        : {}),
    });
    switch (source.kind) {
      case 'withholding': {
        const data = source.data as OfficialWithholdingData;
        this.form.patchValue({
          withholding_type: data.withholding_type,
          applies_to: data.applies_to,
          supplier_type_filter: data.supplier_type_filter,
          rate: toPercentText(data.rate),
          min_uvt_threshold: toText(data.min_uvt_threshold),
        });
        const has_siblings = this.versions().some(
          (item) =>
            item.kind === source.kind &&
            item.code === source.code &&
            item.id !== source.id,
        );
        if (mode === 'version' || has_siblings) {
          // Quienes siguen el concepto aceptaron esa operación y no otra.
          this.form.controls.withholding_type.disable();
          this.form.controls.applies_to.disable();
          this.form.controls.supplier_type_filter.disable();
        }
        break;
      }
      case 'tax_rate': {
        const data = source.data as OfficialTaxRateData;
        this.form.patchValue({
          tax_type: data.tax_type,
          treatment: data.treatment,
          rate: toPercentText(data.rate),
          detail: data.detail ?? '',
        });
        break;
      }
      case 'product_category': {
        const data = source.data as OfficialProductCategoryData;
        this.form.patchValue({
          tax_rate_code: data.tax_rate_code,
          examples: data.examples.join(', '),
          condition: data.condition ?? '',
        });
        break;
      }
      case 'salary_table': {
        const { brackets } = source.data as OfficialSalaryTableData;
        while (this.brackets.length < brackets.length) this.addBracket();
        this.brackets.patchValue(
          brackets.map((row) => ({
            to_uvt: toText(row.to_uvt),
            rate: toPercentText(row.marginal_rate),
            add_uvt: toText(row.add_uvt),
          })),
        );
      }
    }
  }

  private text(
    value = '',
    ...validators: ValidatorFn[]
  ): FormControl<string> {
    return new FormControl(value, { nonNullable: true, validators });
  }
}
