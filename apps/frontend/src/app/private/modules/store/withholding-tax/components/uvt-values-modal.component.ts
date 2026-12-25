import { Component, computed, effect, inject, input, model, output } from '@angular/core';
import {
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
} from '../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { CreateUvtValueDto, UvtValue } from '../interfaces/withholding.interface';

/**
 * Registers the UVT (peso value) of a tax year. Presentational: the parent
 * (store or organization) owns the request, so both Retenciones screens share
 * the same modal. Saving a year overrides the official value (QUI-1207).
 */
@Component({
  selector: 'app-uvt-values-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    InputComponent,
  ],
  template: `
    <app-modal [(isOpen)]="isOpen" size="md" title="Valor de la UVT por año">
      <p class="text-sm text-text-secondary mb-4">
        Vendix ya trae la UVT oficial de cada año. Registra un valor propio solo en casos
        excepcionales: aplica a toda tu organización y reemplaza al oficial de ese año.
      </p>

      <form [formGroup]="form" class="grid grid-cols-1 md:grid-cols-2 gap-4">
        <app-input
          label="Año"
          type="number"
          placeholder="Ej: 2026"
          formControlName="year"
          [required]="true"
        ></app-input>
        <app-input
          label="Valor de la UVT (COP)"
          type="number"
          placeholder="Ej: 52374"
          formControlName="value_cop"
          [required]="true"
        ></app-input>
      </form>

      @if (values().length > 0) {
        <h3 class="text-sm font-semibold text-text-primary mt-5 mb-2">Valores que usa tu organización</h3>
        <ul class="divide-y divide-[var(--color-border)] border border-border rounded-lg">
          @for (item of values(); track item.year) {
            <li class="flex items-center justify-between gap-2 px-3 py-2 text-sm">
              <span>
                <span class="font-medium">{{ item.year }}</span>
                <span class="text-text-secondary">
                  · {{ item.source === 'official' ? 'Oficial' : 'Valor propio' }}
                </span>
              </span>
              <span class="flex items-center gap-2 text-text-secondary">
                {{ formatCurrency(item.value_cop) }}
                @if (item.source === 'organization' && item.official_value_cop) {
                  <app-button
                    variant="outline"
                    size="sm"
                    [disabled]="saving()"
                    (clicked)="inherit.emit(item.year)"
                  >Usar la oficial ({{ formatCurrency(item.official_value_cop) }})</app-button>
                }
              </span>
            </li>
          }
        </ul>
      }

      <div slot="footer" class="flex justify-end gap-3 pt-4 border-t border-border mt-4">
        <app-button variant="outline" (clicked)="isOpen.set(false)">Cancelar</app-button>
        <app-button
          variant="primary"
          [disabled]="form.invalid || saving()"
          [loading]="saving()"
          (clicked)="onSave()"
        >
          <app-icon name="save" [size]="16" slot="icon"></app-icon>
          Guardar UVT
        </app-button>
      </div>
    </app-modal>
  `,
})
export class UvtValuesModalComponent {
  private readonly currency = inject(CurrencyFormatService);

  readonly isOpen = model<boolean>(false);
  readonly values = input<UvtValue[]>([]);
  readonly saving = input<boolean>(false);
  /** Year pre-filled when the modal opens (usually the current year). */
  readonly suggestedYear = input<number>(new Date().getFullYear());
  readonly save = output<CreateUvtValueDto>();
  /** Año cuyo valor propio se quita para volver al oficial. */
  readonly inherit = output<number>();

  readonly form = new FormGroup({
    year: new FormControl<number | null>(null, [
      Validators.required,
      Validators.min(2006),
      Validators.max(2100),
    ]),
    value_cop: new FormControl<number | null>(null, [
      Validators.required,
      Validators.min(1),
    ]),
  });

  private readonly registeredByYear = computed(
    () => new Map(this.values().map((v) => [Number(v.year), Number(v.value_cop)])),
  );

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      const year = this.suggestedYear();
      this.form.reset({
        year,
        value_cop: this.registeredByYear().get(year) ?? null,
      });
    });
  }

  onSave(): void {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }
    const raw = this.form.getRawValue();
    this.save.emit({ year: Number(raw.year), value_cop: Number(raw.value_cop) });
  }

  formatCurrency(value: number | string): string {
    return this.currency.format(Number(value) || 0, 0);
  }
}
