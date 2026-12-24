import {
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  OnInit,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormGroup } from '@angular/forms';
import {
  ButtonComponent,
  IconComponent,
  SelectorComponent,
  SelectorOption,
  ToggleComponent,
} from '../../../../../shared/components';
import { describeTaxRate } from '../../../../../shared/official-fiscal/official-fiscal.model';
import {
  FiscalCategorySuggestion,
  StoreOfficialFiscalService,
} from '../../../../../shared/official-fiscal/store-official-fiscal.service';
import {
  FiscalSuggestionPlan,
  hasIva,
  planFiscalSuggestion,
  StoreTaxLike,
  TaxPrefill,
  withoutIva,
} from '../utils/fiscal-category.util';

/**
 * QUI-1208 — categoría fiscal del producto. Propone el impuesto de la tabla
 * oficial y lo deja puesto en el formulario; la persona lo puede cambiar.
 * También guarda «Excluido de IVA», que no es lo mismo que exento (IVA 0 %).
 *
 * Trabaja sobre los controles `tax_category_ids`, `fiscal_category_code` e
 * `iva_excluded` de `form`. Solo cambia impuestos por una acción de la persona:
 * abrir un producto nunca los toca.
 */
@Component({
  selector: 'app-fiscal-category-picker',
  standalone: true,
  imports: [ButtonComponent, IconComponent, SelectorComponent, ToggleComponent],
  template: `
    <div class="space-y-3">
      @if (options().length > 1) {
        <app-selector
          label="Categoría fiscal (opcional)"
          placeholder="Elige qué vendes para ver el impuesto sugerido"
          searchPlaceholder="Buscar: arroz, huevos, restaurante..."
          [options]="options()"
          [searchable]="true"
          [value]="code()"
          (valueChange)="choose($event)"
        ></app-selector>
      }

      @if (suggestion(); as current) {
        <div
          class="rounded-xl border border-border bg-surface p-3 text-sm text-text-secondary"
          data-testid="fiscal-suggestion"
        >
          <p class="text-text-primary">
            Impuesto sugerido: <strong>{{ taxLabel() }}</strong>
          </p>
          @if (current.category.data.condition; as condition) {
            <p class="mt-1">{{ condition }}</p>
          }
          @switch (plan()?.status) {
            @case ('ready') {
              @if (isApplied()) {
                <p class="mt-1">Ya está puesto en este producto. Puedes cambiarlo.</p>
              } @else {
                <app-button class="mt-2 inline-block" variant="outline" size="sm" (clicked)="apply()">
                  Usar este impuesto
                </app-button>
              }
            }
            @case ('missing') {
              <p class="mt-1">Tu tienda todavía no tiene creado este impuesto.</p>
              <app-button class="mt-2 inline-block" variant="outline" size="sm" (clicked)="requestTax()">
                <app-icon name="plus" [size]="14" slot="icon"></app-icon>
                Crear impuesto
              </app-button>
            }
            @case ('vat_blocked') {
              <p class="mt-1">
                Tu comercio no es responsable de IVA, por eso no se agrega al producto.
              </p>
            }
            @case ('informative') {
              <p class="mt-1">{{ current.tax.data.detail || 'Es informativo: no se agrega al precio.' }}</p>
            }
          }
          <p class="mt-2 text-xs">
            Norma: {{ current.category.source_ref }}
            @if (current.category.source_url; as url) {
              ·
              <a [href]="url" target="_blank" rel="noopener" class="font-medium text-primary hover:underline">Ver norma</a>
            }
          </p>
        </div>
      }

      <div class="flex items-start gap-3">
        <app-toggle
          ariaLabel="Excluido de IVA"
          [checked]="excluded()"
          (toggled)="setExcluded($event)"
        ></app-toggle>
        <div class="min-w-0">
          <p class="text-sm font-medium text-text-primary">Excluido de IVA</p>
          <p class="text-xs text-text-secondary">
            No causa IVA y así sale en la factura. Si es exento, no lo marques: asigna un IVA del 0 %.
          </p>
        </div>
      </div>

      <p class="flex items-start gap-1.5 text-xs text-text-secondary">
        <app-icon name="info" [size]="14" class="mt-0.5 shrink-0"></app-icon>
        <span>Vendix solo sugiere: la última palabra sobre el impuesto la tiene tu contador.</span>
      </p>
    </div>
  `,
})
export class FiscalCategoryPickerComponent implements OnInit {
  private readonly api = inject(StoreOfficialFiscalService);
  private readonly destroyRef = inject(DestroyRef);

  readonly form = input.required<FormGroup>();
  readonly taxCategories = input.required<readonly StoreTaxLike[]>();
  readonly vatBlocked = input(false);
  /** La persona quiere crear el impuesto sugerido que su tienda no tiene. */
  readonly createTax = output<TaxPrefill>();

  private readonly suggestions = signal<FiscalCategorySuggestion[]>([]);
  readonly code = signal<string | null>(null);
  readonly excluded = signal(false);
  private readonly taxIds = signal<number[]>([]);

  readonly options = computed<SelectorOption[]>(() => {
    const options: SelectorOption[] = this.suggestions().map(({ category, tax }) => ({
      value: category.code,
      label: category.name,
      description: [describeTaxRate(tax.data), ...category.data.examples].join(' · '),
    }));
    const code = this.code();
    // Lo guardado se sigue viendo aunque la categoría ya no esté vigente.
    if (code && !options.some((option) => option.value === code)) {
      options.push({ value: code, label: `${code} (ya no está vigente)` });
    }
    return [{ value: '', label: 'Sin categoría fiscal' }, ...options];
  });
  readonly suggestion = computed(
    () => this.suggestions().find(({ category }) => category.code === this.code()) ?? null,
  );
  readonly taxLabel = computed(() => {
    const suggestion = this.suggestion();
    return suggestion ? describeTaxRate(suggestion.tax.data) : '';
  });
  readonly plan = computed<FiscalSuggestionPlan | null>(() => {
    const suggestion = this.suggestion();
    return suggestion
      ? planFiscalSuggestion(suggestion, this.taxIds(), this.taxCategories(), this.vatBlocked())
      : null;
  });
  readonly isApplied = computed(() => {
    const plan = this.plan();
    if (plan?.status !== 'ready' || plan.excluded !== this.excluded()) return false;
    const current = this.taxIds();
    return (
      plan.taxIds.length === current.length && plan.taxIds.every((id) => current.includes(id))
    );
  });

  constructor() {
    // Asignar un IVA a mano deja de ser excluido: las dos cosas no conviven.
    effect(() => {
      if (this.excluded() && hasIva(this.taxIds(), this.taxCategories())) {
        untracked(() => this.patch({ iva_excluded: false }));
      }
    });
  }

  ngOnInit(): void {
    this.read();
    this.form()
      .valueChanges.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.read());
    this.api
      .getTable()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ categories }) => this.suggestions.set(categories),
        // Es una ayuda: si no carga, el producto se edita igual que siempre.
        error: () => undefined,
      });
  }

  choose(value: string | number | null): void {
    this.patch({ fiscal_category_code: value ? String(value) : null });
    // La marca de la categoría anterior no se queda, aunque falte el impuesto.
    const treatment = this.suggestion()?.tax.data.treatment;
    if (treatment && treatment !== 'excluido' && this.excluded()) {
      this.patch({ iva_excluded: false });
    }
    this.apply();
  }

  apply(): void {
    const plan = this.plan();
    if (plan?.status !== 'ready') return;
    this.patch({ tax_category_ids: plan.taxIds, iva_excluded: plan.excluded });
  }

  setExcluded(excluded: boolean): void {
    this.patch(
      excluded
        ? {
            iva_excluded: true,
            tax_category_ids: withoutIva(this.taxIds(), this.taxCategories()),
          }
        : { iva_excluded: false },
    );
  }

  requestTax(): void {
    const plan = this.plan();
    if (plan?.status === 'missing') this.createTax.emit(plan.prefill);
  }

  private patch(value: Record<string, unknown>): void {
    this.form().patchValue(value);
    this.form().markAsDirty();
  }

  private read(): void {
    // `getRawValue`: un control deshabilitado también cuenta.
    const value = this.form().getRawValue();
    const ids = ((value.tax_category_ids ?? []) as unknown[]).map(Number);
    const current = untracked(this.taxIds);
    if (ids.length !== current.length || ids.some((id, i) => id !== current[i])) {
      this.taxIds.set(ids);
    }
    this.code.set(value.fiscal_category_code || null);
    this.excluded.set(value.iva_excluded === true);
  }
}
