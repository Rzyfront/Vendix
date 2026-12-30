import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';

import {
  ButtonComponent,
  InputComponent,
  ToastService,
  ToggleComponent,
} from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import {
  AiTopupOfferAdmin,
  AiTopupOfferChange,
  AiTopupOfferTerms,
  AiTopupOffersAdminService,
} from '../../services/ai-topup-offers-admin.service';
import { AiTopupInvoicingComponent } from './ai-topup-invoicing.component';

const MILLION = 1_000_000;

type OfferForm = FormGroup<{
  millions: FormControl<number | string | null>;
  price: FormControl<number | string | null>;
  validity_days: FormControl<number | string | null>;
  is_active: FormControl<boolean>;
}>;

interface OfferCard {
  offer: AiTopupOfferAdmin;
  form: OfferForm;
}

/** Tokens go in millions, so nobody has to count zeros. */
function offerForm(offer: AiTopupOfferAdmin): OfferForm {
  return new FormGroup({
    millions: new FormControl<number | string | null>(offer.tokens / MILLION, [
      Validators.required,
      Validators.min(1),
      Validators.max(2000),
    ]),
    price: new FormControl<number | string | null>(offer.price, [
      Validators.required,
      Validators.min(1500),
      Validators.max(10_000_000),
    ]),
    validity_days: new FormControl<number | string | null>(offer.validity_days, [
      Validators.required,
      Validators.min(1),
      Validators.max(365),
      Validators.pattern(/^\d+$/),
    ]),
    is_active: new FormControl(offer.is_active, { nonNullable: true }),
  });
}

/**
 * QUI-1475 — sizes, prices and validity of the AI top-ups. A change applies to
 * the next purchase; what stores already bought stays as it was sold.
 */
@Component({
  selector: 'app-ai-topup-offers',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    AiTopupInvoicingComponent,
    ButtonComponent,
    InputComponent,
    ToggleComponent,
    PanelDatePipe,
  ],
  template: `
    <div class="flex flex-col gap-4 px-2 py-4 md:px-6">
      <p class="text-sm text-text-secondary">
        Los cambios aplican desde la próxima compra. Las recargas ya compradas no cambian.
      </p>

      @if (loading()) {
        <p class="py-8 text-center text-sm text-text-secondary" role="status">Cargando recargas…</p>
      } @else if (error(); as message) {
        <div class="flex flex-col items-center gap-3 py-8 text-center">
          <p class="text-sm text-text-secondary" role="alert">{{ message }}</p>
          <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
        </div>
      } @else {
        <div class="grid grid-cols-1 gap-4 lg:grid-cols-3">
          @for (card of cards(); track card.offer.id) {
            <form
              [formGroup]="card.form"
              (ngSubmit)="save(card)"
              class="flex flex-col gap-3 rounded-card border border-border bg-surface p-4"
            >
              <div class="flex items-center justify-between gap-3">
                <h2 class="text-base font-bold text-text-primary">{{ card.offer.name }}</h2>
                <app-toggle
                  formControlName="is_active"
                  labelRight="A la venta"
                  [ariaLabel]="'Vender la recarga ' + card.offer.name"
                ></app-toggle>
              </div>
              <app-input
                label="Tokens (en millones)"
                type="number"
                inputMode="decimal"
                step="any"
                [required]="true"
                formControlName="millions"
                [control]="card.form.controls.millions"
              ></app-input>
              <app-input
                label="Precio en pesos"
                [currency]="true"
                [currencyDecimals]="0"
                [required]="true"
                formControlName="price"
                [control]="card.form.controls.price"
              ></app-input>
              <app-input
                label="Vigencia en días"
                type="number"
                inputMode="numeric"
                [required]="true"
                formControlName="validity_days"
                [control]="card.form.controls.validity_days"
              ></app-input>
              <div class="flex justify-end">
                <app-button
                  type="submit"
                  variant="primary"
                  size="sm"
                  [loading]="savingId() === card.offer.id"
                  [disabled]="savingId() !== null"
                  [ariaLabel]="'Guardar la recarga ' + card.offer.name"
                >
                  Guardar
                </app-button>
              </div>
            </form>
          }
        </div>

        <section class="rounded-card border border-border bg-surface p-4">
          <h2 class="mb-3 text-base font-bold text-text-primary">Últimos cambios</h2>
          @if (changes().length === 0) {
            <p class="text-sm text-text-secondary">Nadie ha cambiado las recargas todavía.</p>
          } @else {
            <ul class="flex flex-col divide-y divide-border">
              @for (change of changes(); track change.id) {
                <li class="flex flex-col gap-1 py-2">
                  <span class="text-sm text-text-primary">
                    <strong>{{ offerName(change) }}:</strong> {{ describe(change) }}
                  </span>
                  <span class="text-xs text-text-secondary">
                    {{ change.changed_by || 'Sin nombre' }} ·
                    {{ change.changed_at | panelDate: 'd MMM y, h:mm a' }}
                  </span>
                </li>
              }
            </ul>
          }
        </section>
      }

      <app-ai-topup-invoicing></app-ai-topup-invoicing>
    </div>
  `,
})
export class AiTopupOffersComponent {
  private readonly api = inject(AiTopupOffersAdminService);
  private readonly toast = inject(ToastService);
  private readonly money = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);

  readonly cards = signal<OfferCard[]>([]);
  readonly changes = signal<AiTopupOfferChange[]>([]);
  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly savingId = signal<number | null>(null);
  private readonly names = computed(
    () => new Map(this.cards().map(({ offer }) => [offer.id, offer.name])),
  );

  constructor() {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.error.set(null);
    this.refresh();
  }

  save(card: OfferCard): void {
    if (this.savingId() !== null) return;
    if (card.form.invalid) {
      card.form.markAllAsTouched();
      this.toast.error('Revisa los valores marcados antes de guardar.');
      return;
    }
    const value = card.form.getRawValue();
    this.savingId.set(card.offer.id);
    this.api
      .update(card.offer.id, {
        tokens: Math.round(Number(value.millions) * MILLION),
        price: Math.round(Number(value.price)),
        validity_days: Number(value.validity_days),
        is_active: value.is_active,
        version: card.offer.version,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.savingId.set(null);
          this.toast.success(`Recarga ${card.offer.name} guardada.`);
          this.refresh(card.offer.id, true);
        },
        error: (err) => {
          this.savingId.set(null);
          this.toast.error(extractApiErrorMessage(err));
          // Someone else changed it: show what it is now before saving again.
          if (err?.error?.error_code === 'AI_TOPUP_010') this.refresh(card.offer.id);
        },
      });
  }

  offerName(change: AiTopupOfferChange): string {
    return this.names().get(change.offer_id ?? 0) ?? 'Recarga';
  }

  describe({ before, after }: AiTopupOfferChange): string {
    if (!before || !after) return 'cambio registrado';
    const parts: string[] = [];
    const add = (key: keyof AiTopupOfferTerms, label: string, show: (v: number) => string) => {
      if (before[key] !== after[key]) {
        parts.push(`${label} de ${show(Number(before[key]))} a ${show(Number(after[key]))}`);
      }
    };
    add('tokens', 'tokens', (v) => `${(v / MILLION).toLocaleString('es-CO')} M`);
    add('price', 'precio', (v) => this.money.format(v, 0));
    add('validity_days', 'vigencia', (v) => `${v} días`);
    if (before.is_active !== after.is_active) {
      parts.push(after.is_active ? 'se puso a la venta' : 'se apagó');
    }
    return parts.join(', ') || 'sin diferencias';
  }

  /**
   * Reads everything again. With `onlyId`, what is being typed in the other
   * sizes is kept. `saved` says if this follows a change that was saved.
   */
  private refresh(onlyId?: number, saved = false): void {
    this.api
      .list()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ offers, changes }) => {
          const current = new Map(this.cards().map((c) => [c.offer.id, c]));
          this.cards.set(
            offers.map((offer) => {
              const kept = current.get(offer.id);
              return kept && onlyId !== undefined && offer.id !== onlyId
                ? kept
                : { offer, form: offerForm(offer) };
            }),
          );
          this.changes.set(changes);
          this.loading.set(false);
        },
        error: (err) => {
          this.loading.set(false);
          if (onlyId === undefined) this.error.set(extractApiErrorMessage(err));
          else {
            this.toast.error(
              saved
                ? 'Se guardó, pero no pudimos actualizar la lista. Recarga la página.'
                : 'No se guardó y no pudimos traer los valores actuales. Recarga la página.',
            );
          }
        },
      });
  }
}
