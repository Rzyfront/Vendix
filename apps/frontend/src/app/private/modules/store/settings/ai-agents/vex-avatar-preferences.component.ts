import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
} from '@angular/core';

import {
  VEX_AVATAR_SCALES,
  VexAvatarSize,
  VexPreferences,
  VexPreferencesService,
  VexVoiceNotice,
} from '../../../../../core/services/vex-preferences.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { ToggleComponent } from '../../../../../shared/components/toggle/toggle.component';
import {
  VEX_FAB_DESKTOP_MIN_WIDTH_PX,
  VEX_FAB_FRAMES,
  vexFabFigureFor,
} from '../../../../../shared/components/vex-floating-avatar/vex-floating-avatar.constants';

const SIZES: readonly { value: VexAvatarSize; label: string }[] = [
  { value: 'small', label: 'Pequeño' },
  { value: 'medium', label: 'Mediano' },
  { value: 'large', label: 'Grande' },
  { value: 'xlarge', label: 'Extra grande' },
];

/**
 * QUI-1446 · El muñequito de Vex para cada persona: qué tan grande lo ve en el
 * computador y en el celular, y cuándo dice en voz alta que terminó. Guarda al
 * elegir y se ve al instante, sin tocar lo de los demás.
 */
@Component({
  selector: 'app-vex-avatar-preferences',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ToggleComponent],
  template: `
    <section
      class="mt-6 rounded-lg border border-[var(--color-border)] bg-surface p-4 sm:p-5"
      aria-labelledby="vex-avatar-preferences-title"
      data-testid="vex-avatar-preferences"
    >
      <h3
        id="vex-avatar-preferences-title"
        class="text-base font-semibold text-[var(--color-text-primary)]"
      >
        El muñequito de Vex, a tu gusto
      </h3>
      <p class="mt-1 text-sm text-[var(--color-text-secondary)]">
        Solo cambia para ti, en todos tus equipos, y se guarda al elegir. Se ve
        y se oye con el avatar flotante activo.
      </p>

      <div class="mt-2 divide-y divide-[var(--color-border)]">
        @for (device of devices(); track device.key) {
          <div class="row" role="group" [attr.aria-labelledby]="device.key">
            <span class="label" [id]="device.key">{{ device.label }}</span>
            <div class="sizes">
              <span class="preview" aria-hidden="true">
                <img
                  [src]="drawing"
                  alt=""
                  [style.width.px]="device.figure.width"
                  [style.height.px]="device.figure.height"
                  [attr.data-testid]="'preview-' + device.key"
                />
              </span>
              <div class="options">
                @for (size of sizes; track size.value) {
                  <button
                    type="button"
                    class="option"
                    [class.active]="preferences()[device.key] === size.value"
                    [attr.aria-pressed]="preferences()[device.key] === size.value"
                    [attr.data-testid]="device.key + '-' + size.value"
                    (click)="saveSize(device.key, size.value)"
                  >
                    {{ size.label }}
                  </button>
                }
              </div>
            </div>
          </div>
        }

        <div class="row" role="group" aria-labelledby="vex-voice-notice">
          <span class="min-w-0">
            <span id="vex-voice-notice" class="label">
              Decir en voz alta cuando termine
            </span>
            <span class="hint">
              Una o dos frases, cuando no haya otro sonido ni una venta en curso.
            </span>
          </span>
          <div class="options">
            @for (option of notices; track option.value) {
              <button
                type="button"
                class="option"
                [class.active]="preferences().voice_notice === option.value"
                [attr.aria-pressed]="preferences().voice_notice === option.value"
                [attr.data-testid]="'voice-' + option.value"
                (click)="save({ voice_notice: option.value })"
              >
                {{ option.label }}
              </button>
            }
          </div>
        </div>

        @if (preferences().voice_notice !== 'never') {
          <div class="row row-toggle">
            <span class="min-w-0">
              <span class="label">No decir datos ni valores en voz alta</span>
              <span class="hint">
                Vex solo avisa que terminó; el resultado lo lees tú.
              </span>
            </span>
            <app-toggle
              ariaLabel="No decir datos ni valores en voz alta"
              data-testid="voice-discreet"
              [checked]="preferences().voice_discreet"
              (toggled)="save({ voice_discreet: $event })"
            />
          </div>
        }
      </div>
    </section>
  `,
  styles: `
    :host {
      display: block;
    }
    .row {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      padding: 0.75rem 0;
    }
    .row-toggle {
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
      min-height: 2.75rem;
    }
    .label {
      display: block;
      font-size: var(--fs-sm);
      font-weight: var(--fw-semibold);
      color: var(--color-text-primary);
    }
    .hint {
      display: block;
      font-size: var(--fs-xs);
      color: var(--color-text-secondary);
    }
    .sizes {
      display: flex;
      align-items: center;
      gap: 0.75rem;
    }
    /* Reserva el tamaño mayor: al elegir, nada alrededor se mueve. */
    .preview {
      display: flex;
      flex-shrink: 0;
      align-items: flex-end;
      justify-content: center;
      width: 4.5rem;
      height: 6.5rem;
    }
    .preview img {
      object-fit: contain;
    }
    .options {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
    }
    .option {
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
    .option:hover {
      border-color: var(--color-primary);
    }
    .option:focus-visible {
      outline: 2px solid var(--color-primary);
      outline-offset: 2px;
    }
    .option.active {
      color: var(--vx-primary-text, var(--color-primary));
      font-weight: var(--fw-bold);
      background: var(--color-primary-light);
      border-color: var(--color-primary);
    }
    @media (min-width: 64em) {
      .row {
        flex-direction: row;
        align-items: center;
        justify-content: space-between;
      }
    }
  `,
})
export class VexAvatarPreferencesComponent {
  private readonly service = inject(VexPreferencesService);
  private readonly toast = inject(ToastService);

  protected readonly preferences = this.service.preferences;
  protected readonly drawing = VEX_FAB_FRAMES[0];
  protected readonly sizes = SIZES;
  protected readonly notices: readonly {
    value: VexVoiceNotice;
    label: string;
  }[] = [
    { value: 'voice_mode', label: 'Solo si estaba en modo voz' },
    { value: 'always', label: 'Siempre' },
    { value: 'never', label: 'Nunca' },
  ];

  /** Con el tamaño real que tendrá en cada equipo. */
  protected readonly devices = computed(() => {
    const { size_desktop, size_mobile } = this.preferences();
    return [
      {
        key: 'size_desktop' as const,
        label: 'Tamaño en el computador',
        figure: vexFabFigureFor(
          VEX_FAB_DESKTOP_MIN_WIDTH_PX,
          VEX_AVATAR_SCALES[size_desktop],
        ),
      },
      {
        key: 'size_mobile' as const,
        label: 'Tamaño en el celular y la tableta',
        figure: vexFabFigureFor(0, VEX_AVATAR_SCALES[size_mobile]),
      },
    ];
  });

  protected saveSize(
    device: 'size_desktop' | 'size_mobile',
    size: VexAvatarSize,
  ): void {
    void this.save(
      device === 'size_desktop' ? { size_desktop: size } : { size_mobile: size },
    );
  }

  protected async save(changes: Partial<VexPreferences>): Promise<void> {
    const current = this.preferences();
    const keys = Object.keys(changes) as (keyof VexPreferences)[];
    if (keys.every((key) => changes[key] === current[key])) return;
    try {
      await this.service.save(changes);
    } catch {
      this.toast.error('No pudimos guardar el ajuste. Quedó como estaba.');
    }
  }
}
