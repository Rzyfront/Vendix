import { ChangeDetectionStrategy, Component, DestroyRef, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { ReadingPreferencesService } from '../../../core/services/reading-preferences.service';
import {
  DEFAULT_READING_PREFERENCES,
  ListDensity,
  PAGE_SIZE_OPTIONS,
  PageSizePreference,
  ReadingPreferences,
  TimeFormat,
} from '../../utils/panel-reading.util';
import { IconComponent } from '../icon/icon.component';
import { ToastService } from '../toast/toast.service';
import { ToggleComponent } from '../toggle/toggle.component';

interface Choice<T> {
  value: T;
  label: string;
  testid: string;
}

/**
 * QUI-1395 · «Lectura y listas» de «Mi perfil»: registros por página, lista
 * compacta, hora de 12 o 24, contraste y movimiento. Es de la persona y la
 * sigue en todos sus equipos. Guarda solo, al elegir: se puede montar en
 * cualquier sección sin depender de su botón de guardar.
 */
@Component({
  selector: 'app-my-profile-reading',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent, ToggleComponent],
  template: `
    <section
      class="rounded-2xl border border-border bg-surface p-4 shadow-sm md:p-6"
      aria-labelledby="reading-title"
    >
      <div class="mb-2 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 id="reading-title" class="text-base font-semibold text-text-primary">Lectura y listas</h2>
          <p class="text-sm text-text-secondary">Se guarda al elegir, en todos tus equipos.</p>
        </div>
        <span
          class="reading-pill inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold text-primary-on-tint"
        >
          <app-icon name="user" [size]="14"></app-icon>
          Solo para ti
        </span>
      </div>

      <div class="divide-y divide-border">
        <div class="reading-row" role="group" aria-labelledby="reading-page-size">
          <span class="min-w-0">
            <span id="reading-page-size" class="reading-label">Registros por página</span>
            <span class="reading-hint">Se aplica al abrir cada lista.</span>
          </span>
          <div class="reading-options">
            @for (option of pageSizes; track option.testid) {
              <button
                type="button"
                class="reading-option"
                [class.active]="preferences().page_size === option.value"
                [attr.aria-pressed]="preferences().page_size === option.value"
                [attr.data-testid]="option.testid"
                (click)="save({ page_size: option.value })"
              >
                {{ option.label }}
              </button>
            }
          </div>
        </div>

        <div class="reading-row" role="group" aria-labelledby="reading-density">
          <span id="reading-density" class="reading-label">Listas</span>
          <div class="reading-options">
            @for (option of densities; track option.testid) {
              <button
                type="button"
                class="reading-option"
                [class.active]="preferences().density === option.value"
                [attr.aria-pressed]="preferences().density === option.value"
                [attr.data-testid]="option.testid"
                (click)="save({ density: option.value })"
              >
                {{ option.label }}
              </button>
            }
          </div>
        </div>

        <div class="reading-row" role="group" aria-labelledby="reading-time">
          <span class="min-w-0">
            <span id="reading-time" class="reading-label">Hora</span>
            <span class="reading-hint">Facturas, tiquetes y reportes no cambian.</span>
          </span>
          <div class="reading-options">
            @for (option of timeFormats; track option.testid) {
              <button
                type="button"
                class="reading-option"
                [class.active]="preferences().time_format === option.value"
                [attr.aria-pressed]="preferences().time_format === option.value"
                [attr.data-testid]="option.testid"
                (click)="save({ time_format: option.value })"
              >
                {{ option.label }}
              </button>
            }
          </div>
        </div>

        <div class="reading-row reading-row-toggle">
          <span class="reading-label">Más contraste</span>
          <app-toggle
            ariaLabel="Más contraste"
            data-testid="reading-contrast"
            [checked]="preferences().high_contrast"
            (toggled)="save({ high_contrast: $event })"
          ></app-toggle>
        </div>

        <div class="reading-row reading-row-toggle">
          <span class="min-w-0">
            <span class="reading-label">Menos movimiento</span>
            @if (deviceReducesMotion) {
              <span class="reading-hint" data-testid="reading-motion-device">Este equipo ya lo pide.</span>
            }
          </span>
          <app-toggle
            ariaLabel="Menos movimiento"
            data-testid="reading-motion"
            [checked]="preferences().reduced_motion"
            (toggled)="save({ reduced_motion: $event })"
          ></app-toggle>
        </div>
      </div>

      <button
        type="button"
        class="mt-2 min-h-11 text-sm font-semibold text-primary-on-tint disabled:opacity-40"
        data-testid="reading-reset"
        [disabled]="isFactory()"
        (click)="restore()"
      >
        Volver a los ajustes de fábrica
      </button>
    </section>
  `,
  styles: `
    :host {
      display: block;
    }

    .reading-pill {
      background: var(--color-primary-light);
    }

    .reading-row {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      padding: 0.75rem 0;
    }

    .reading-row-toggle {
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
      min-height: 2.75rem;
    }

    .reading-label {
      display: block;
      font-size: var(--fs-sm);
      font-weight: var(--fw-semibold);
      color: var(--color-text-primary);
    }

    .reading-hint {
      display: block;
      font-size: var(--fs-xs);
      color: var(--color-text-secondary);
    }

    .reading-options {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
    }

    .reading-option {
      min-width: 2.75rem;
      min-height: 2.75rem;
      padding: 0.25rem 0.75rem;
      font-size: var(--fs-sm);
      font-weight: var(--fw-medium);
      color: var(--color-text-secondary);
      background: transparent;
      border: 2px solid var(--color-border);
      border-radius: var(--radius-md);
      cursor: pointer;
    }

    .reading-option:hover {
      border-color: var(--color-primary);
    }

    .reading-option:focus-visible {
      outline: 2px solid var(--color-primary);
      outline-offset: 2px;
    }

    .reading-option.active {
      color: var(--vx-primary-text, var(--color-primary));
      font-weight: var(--fw-bold);
      background: var(--color-primary-light);
      border-color: var(--color-primary);
    }

    @media (min-width: 48em) {
      .reading-row {
        flex-direction: row;
        align-items: center;
        justify-content: space-between;
      }
    }
  `,
})
export class MyProfileReadingComponent {
  private readonly service = inject(ReadingPreferencesService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly preferences = this.service.preferences;
  protected readonly isFactory = this.service.isFactory;
  protected readonly deviceReducesMotion =
    window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;

  protected readonly pageSizes: readonly Choice<PageSizePreference | null>[] = [
    { value: null, label: 'La de cada lista', testid: 'reading-page-size-own' },
    ...PAGE_SIZE_OPTIONS.map((size) => ({
      value: size,
      label: String(size),
      testid: `reading-page-size-${size}`,
    })),
  ];
  protected readonly densities: readonly Choice<ListDensity>[] = [
    { value: 'comfortable', label: 'Cómodas', testid: 'reading-density-comfortable' },
    { value: 'compact', label: 'Compactas', testid: 'reading-density-compact' },
  ];
  protected readonly timeFormats: readonly Choice<TimeFormat | null>[] = [
    { value: null, label: 'La de cada pantalla', testid: 'reading-time-own' },
    { value: '12h', label: '12 horas', testid: 'reading-time-12h' },
    { value: '24h', label: '24 horas', testid: 'reading-time-24h' },
  ];

  protected restore(): void {
    this.save({ ...DEFAULT_READING_PREFERENCES });
  }

  protected save(changes: Partial<ReadingPreferences>): void {
    const current = this.preferences();
    const keys = Object.keys(changes) as (keyof ReadingPreferences)[];
    if (keys.every((key) => changes[key] === current[key])) return;
    this.service
      .save(changes)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        error: () => this.toast.error('No pudimos guardar el ajuste. Quedó como estaba.'),
      });
  }
}
