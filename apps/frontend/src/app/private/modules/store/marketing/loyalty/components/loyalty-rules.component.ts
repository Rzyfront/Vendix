import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { ReactiveFormsModule } from '@angular/forms';

import {
  InputComponent,
  SelectorComponent,
  TextareaComponent,
  type SelectorOption,
} from '../../../../../../shared/components';
import { LoyaltyEditorStore } from '../services/loyalty-editor.store';
import { MAX_TERMS, tooLong } from '../utils/loyalty-card.util';
import { LoyaltyItemsPickerComponent } from './loyalty-items-picker.component';
import { LoyaltyRewardPickerComponent, type LoyaltyRewardPick } from './loyalty-reward-picker.component';

const plural = (value: number, one: string, many: string) => `${value} ${value === 1 ? one : many}`;
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

function waiting(minutes: number): string {
  if (!minutes) return 'Sin espera';
  if (minutes % 1440 === 0) return plural(minutes / 1440, 'día', 'días');
  return minutes % 60 === 0
    ? plural(minutes / 60, 'hora', 'horas')
    : plural(minutes, 'minuto', 'minutos');
}

/** A value saved with another tool stays in the list. */
const choices = (
  values: number[],
  current: number,
  label: (value: number) => string,
): SelectorOption[] =>
  [...new Set([...values, current])]
    .sort((a, b) => a - b)
    .map((value) => ({ value, label: label(value) }));

/** «Cómo se gana» and «Qué gana». */
@Component({
  selector: 'app-loyalty-rules',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ReactiveFormsModule,
    InputComponent,
    LoyaltyItemsPickerComponent,
    LoyaltyRewardPickerComponent,
    SelectorComponent,
    TextareaComponent,
  ],
  host: { class: 'block space-y-4 md:space-y-6' },
  template: `
    @let rules = editor.rules();
    <section
      class="rounded-2xl border border-border bg-surface p-4 md:p-6"
      aria-labelledby="loyalty-earn"
      [formGroup]="editor.form"
    >
      <h2 id="loyalty-earn" class="mb-4 text-base font-bold text-text-primary">Cómo se gana</h2>
      <div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        <app-selector formControlName="earn_mode" label="Se suma un sello por" [options]="modes" />
        @if (rules.earn_mode === 'amount') {
          <app-input
            formControlName="amount_per_stamp"
            label="Un sello por cada"
            [currency]="true"
            [required]="true"
          />
        }
        <app-input
          formControlName="min_purchase"
          label="Compra mínima"
          placeholder="Sin mínimo"
          [currency]="true"
        />
        <app-selector
          formControlName="stamps_required"
          label="Sellos para completar"
          [options]="required()"
        />
        <app-selector
          formControlName="welcome_stamps"
          label="Sello de regalo al empezar"
          [options]="welcome()"
        />
        <app-selector
          formControlName="cooldown_minutes"
          label="Espera entre sellos"
          [options]="cooldown()"
        />
        <app-selector
          formControlName="inactivity_months"
          label="La tarjeta vence"
          [options]="inactivity()"
        />
        @if (rules.earn_mode !== 'purchase') {
          <app-selector
            formControlName="max_stamps_per_sale"
            label="Máximo de sellos por compra"
            [options]="perSale()"
          />
        }
      </div>
      @if (rules.earn_mode === 'product') {
        <div class="mt-4 grid gap-4 sm:grid-cols-2">
          <app-loyalty-items-picker
            label="Productos que suman"
            [value]="rules.earn_product_ids"
            [known]="editor.program()?.earn_products ?? []"
            (picked)="editor.form.controls.earn_product_ids.setValue($event)"
          />
          <app-loyalty-items-picker
            kind="categories"
            label="Categorías que suman"
            [value]="rules.earn_category_ids"
            [known]="editor.program()?.earn_categories ?? []"
            (picked)="editor.form.controls.earn_category_ids.setValue($event)"
          />
        </div>
      }
    </section>

    <section
      class="rounded-2xl border border-border bg-surface p-4 md:p-6"
      aria-labelledby="loyalty-reward"
      [formGroup]="editor.form"
    >
      <h2 id="loyalty-reward" class="mb-4 text-base font-bold text-text-primary">Qué gana</h2>
      <div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        <app-selector formControlName="reward_type" label="Premio" [options]="rewards" />
        @switch (rules.reward_type) {
          @case ('product') {
            <app-loyalty-reward-picker
              [productId]="rules.reward_product_id"
              [variantId]="rules.reward_variant_id"
              [productName]="editor.program()?.reward_product?.name ?? null"
              (picked)="pick($event)"
            />
          }
          @case ('percent') {
            <app-input
              formControlName="reward_value"
              type="number"
              label="Porcentaje de descuento"
              [min]="1"
              [max]="100"
              [required]="true"
            />
            <app-input
              formControlName="reward_max_discount"
              label="Hasta"
              placeholder="Sin tope"
              [currency]="true"
            />
          }
          @default {
            <app-input
              formControlName="reward_value"
              label="Valor"
              [currency]="true"
              [required]="true"
            />
          }
        }
        @if (rules.reward_type !== 'store_credit') {
          <app-selector
            formControlName="claim_days"
            label="Tiempo para reclamarlo"
            [options]="claim()"
          />
        }
        <app-selector formControlName="on_complete" label="Al completar" [options]="endings" />
      </div>
      @if (soldOut()) {
        <p class="mt-3 text-sm text-text-primary" role="status">
          Ese producto ya no se vende. Escoge otro para las tarjetas nuevas.
        </p>
      }
      <div class="mt-4 rounded-xl bg-primary/5 p-3" aria-live="polite" data-testid="loyalty-estimate">
        @if (editor.estimate() === undefined) {
          <p class="text-sm text-text-secondary">Calculando el costo…</p>
        } @else if (editor.estimateText(); as cost) {
          <p class="text-sm font-semibold text-text-primary">{{ cost }}</p>
          @if (editor.estimateNote(); as note) {
            <p class="mt-1 text-xs text-text-secondary">{{ note }}</p>
          }
        } @else {
          <p class="text-sm text-text-secondary">
            {{ editor.pending() ?? 'No hay datos para calcular el costo.' }}
          </p>
        }
      </div>
      <div class="mt-4">
        <app-textarea
          formControlName="terms_text"
          label="Condiciones adicionales"
          helperText="Se suman a las que Vendix escribe con tus reglas. Máximo 1500 letras."
          [error]="termsError()"
          [rows]="3"
        />
      </div>
    </section>
  `,
})
export class LoyaltyRulesComponent {
  protected readonly editor = inject(LoyaltyEditorStore);

  protected readonly modes: SelectorOption[] = [
    { value: 'purchase', label: 'Cada compra' },
    { value: 'amount', label: 'Cada cierto monto' },
    { value: 'product', label: 'Cada producto escogido' },
  ];
  protected readonly rewards: SelectorOption[] = [
    { value: 'product', label: 'Producto gratis' },
    { value: 'percent', label: 'Porcentaje de descuento' },
    { value: 'fixed', label: 'Valor de descuento' },
    { value: 'store_credit', label: 'Saldo a favor' },
  ];
  protected readonly endings: SelectorOption[] = [
    { value: 'restart', label: 'Empieza otra tarjeta' },
    { value: 'stop', label: 'Termina' },
  ];

  protected readonly required = computed(() =>
    choices(range(3, 20), this.editor.rules().stamps_required, String),
  );
  /** Two purchases are always left to make. */
  protected readonly welcome = computed(() => {
    const { stamps_required, welcome_stamps } = this.editor.rules();
    return choices(range(0, Math.min(3, stamps_required - 2)), welcome_stamps, (value) =>
      value ? String(value) : 'Ninguno',
    );
  });
  protected readonly cooldown = computed(() =>
    choices([0, 60, 120, 240, 480, 720, 1440], this.editor.rules().cooldown_minutes, waiting),
  );
  protected readonly inactivity = computed(() =>
    choices([0, 3, 6, 12, 24], this.editor.rules().inactivity_months ?? 0, (value) =>
      value ? `Tras ${plural(value, 'mes', 'meses')} sin comprar` : 'Nunca',
    ),
  );
  protected readonly perSale = computed(() =>
    choices([1, 2, 3, 4, 5, 10, 20], this.editor.rules().max_stamps_per_sale, String),
  );
  protected readonly claim = computed(() =>
    choices([7, 15, 30, 60, 90, 180, 365], this.editor.rules().claim_days, (value) =>
      plural(value, 'día', 'días'),
    ),
  );
  protected readonly termsError = computed(() =>
    tooLong(this.editor.rules().terms_text, MAX_TERMS),
  );
  protected readonly soldOut = computed(() => {
    const saved = this.editor.program()?.reward_product;
    return (
      saved != null && !saved.available && saved.id === this.editor.rules().reward_product_id
    );
  });

  protected pick({ product_id, variant_id, name }: LoyaltyRewardPick): void {
    this.editor.rewardName.set(name);
    this.editor.form.patchValue({ reward_product_id: product_id, reward_variant_id: variant_id });
  }
}
