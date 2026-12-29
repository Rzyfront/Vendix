import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';

import {
  ButtonComponent,
  InputComponent,
  ToastService,
} from '../../../../../../shared/components';
import { approxAiMessagesText } from '../../../../../../shared/components/ai-tier-badge/ai-tier-badge.component';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { AiRates, AiRatesAdminService } from '../../services/ai-rates-admin.service';

const MAX_TOKENS = 50_000_000;

const FIELDS: ReadonlyArray<{ key: keyof AiRates; label: string }> = [
  { key: 'image', label: 'Una imagen creada o editada' },
  { key: 'voice_minute', label: 'Un minuto de voz' },
  { key: 'dictation_minute', label: 'Un minuto de dictado' },
  { key: 'classification', label: 'Una clasificación' },
];

function rateControl(): FormControl<number | string | null> {
  return new FormControl<number | string | null>(null, [
    Validators.required,
    Validators.min(0),
    Validators.max(MAX_TOKENS),
    Validators.pattern(/^\d+$/),
  ]);
}

/**
 * QUI-1477 — what each AI use takes from the single balance of the stores. A
 * change applies to what is spent from then on, never to what was spent.
 */
@Component({
  selector: 'app-ai-rates',
  standalone: true,
  imports: [ReactiveFormsModule, ButtonComponent, InputComponent],
  template: `
    <div class="flex flex-col gap-4 px-2 py-4 md:px-6">
      <p class="text-sm text-text-secondary">
        Cuántos tokens del saldo de IA gasta cada uso. Los cambios aplican a lo que las tiendas
        gasten desde ahora; lo ya gastado no cambia. El chat y la lectura de documentos gastan sus
        tokens reales. Las búsquedas y la voz del dispositivo no gastan.
      </p>

      @if (loading()) {
        <p class="py-8 text-center text-sm text-text-secondary" role="status">
          Cargando equivalencias…
        </p>
      } @else if (error(); as message) {
        <div class="flex flex-col items-center gap-3 py-8 text-center">
          <p class="text-sm text-text-secondary" role="alert">{{ message }}</p>
          <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
        </div>
      } @else {
        <form
          [formGroup]="form"
          (ngSubmit)="save()"
          class="flex flex-col gap-4 rounded-card border border-border bg-surface p-4"
        >
          <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
            @for (field of fields; track field.key) {
              <app-input
                [label]="field.label + ' (tokens)'"
                type="number"
                inputMode="numeric"
                [min]="0"
                [required]="true"
                [formControlName]="field.key"
                [control]="form.controls[field.key]"
                [helperText]="hints()[field.key]"
              ></app-input>
            }
          </div>
          <div class="flex justify-end">
            <app-button
              type="submit"
              variant="primary"
              size="sm"
              [loading]="saving()"
              [disabled]="saving()"
            >
              Guardar
            </app-button>
          </div>
        </form>
      }
    </div>
  `,
})
export class AiRatesComponent {
  private readonly api = inject(AiRatesAdminService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly fields = FIELDS;
  readonly form = new FormGroup({
    image: rateControl(),
    voice_minute: rateControl(),
    dictation_minute: rateControl(),
    classification: rateControl(),
  });
  readonly loading = signal(true);
  readonly saving = signal(false);
  readonly error = signal<string | null>(null);
  private readonly defaults = signal<AiRates | null>(null);
  private readonly typed = toSignal(this.form.valueChanges, { initialValue: this.form.value });

  /** «Unos 2 mensajes · inicial 350.000», while typing. */
  readonly hints = computed<Record<keyof AiRates, string>>(() => {
    const typed = this.typed();
    const defaults = this.defaults();
    const hint = (key: keyof AiRates): string => {
      const tokens = Number(typed[key] ?? 0);
      const spends = tokens > 0 ? `Gasta ${approxAiMessagesText(tokens)}` : 'No gasta';
      return defaults
        ? `${spends} · valor inicial ${defaults[key].toLocaleString('es-CO')}`
        : spends;
    };
    return {
      image: hint('image'),
      voice_minute: hint('voice_minute'),
      dictation_minute: hint('dictation_minute'),
      classification: hint('classification'),
    };
  });

  constructor() {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.error.set(null);
    this.api
      .get()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ rates, defaults }) => {
          this.defaults.set(defaults);
          this.form.setValue(this.pick(rates));
          this.loading.set(false);
        },
        error: (err) => {
          this.error.set(extractApiErrorMessage(err));
          this.loading.set(false);
        },
      });
  }

  save(): void {
    if (this.saving()) return;
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      this.toast.error('Revisa los valores marcados antes de guardar.');
      return;
    }
    const value = this.form.getRawValue();
    this.saving.set(true);
    this.api
      .update({
        image: Number(value.image),
        voice_minute: Number(value.voice_minute),
        dictation_minute: Number(value.dictation_minute),
        classification: Number(value.classification),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ rates }) => {
          this.saving.set(false);
          this.form.setValue(this.pick(rates));
          this.toast.success('Equivalencias guardadas. Aplican desde ahora.');
        },
        error: (err) => {
          this.saving.set(false);
          this.toast.error(extractApiErrorMessage(err));
        },
      });
  }

  private pick(rates: AiRates): AiRates {
    const { image, voice_minute, dictation_minute, classification } = rates;
    return { image, voice_minute, dictation_minute, classification };
  }
}
