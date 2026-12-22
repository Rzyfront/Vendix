import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { activeVoiceSourceLabel } from '../../../../../../../core/services/voice-readout.types';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { KdsStationsService } from '../../services/kds-stations.service';
import { KdsVoicePreferencesService } from '../../services/kds-voice-preferences.service';
import { KdsVoiceService } from '../../services/kds-voice.service';

/**
 * QUI-1272 / QUI-1298 — botón de voz del tablero, indicador de la voz activa y,
 * si algo le impide sonar o cambió de voz en modo automático, el motivo.
 * Va en el cuerpo del tablero y no en el sticky header, que se oculta a pantalla
 * completa. Con la voz apagada en la configuración del KDS no dibuja nada.
 */
@Component({
  selector: 'app-kds-voice-bar',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (voice.available()) {
      <div class="kds-voice">
        <button
          type="button"
          class="kds-voice__btn"
          [class.is-on]="voice.enabled()"
          [attr.aria-pressed]="voice.enabled()"
          (click)="voice.setEnabled(!voice.enabled())"
        >
          <app-icon [name]="voice.enabled() ? 'volume-2' : 'volume-x'" [size]="16" />
          {{ voice.enabled() ? 'Voz encendida' : 'Voz apagada' }}
        </button>
        @if (activeSourceChip(); as chip) {
          <span class="kds-voice__source" data-testid="kds-voice-active-source">{{ chip }}</span>
        }
        @if (message(); as text) {
          <span class="kds-voice__notice" role="status">{{ text }}</span>
        }
      </div>
    }
  `,
  styles: [
    `
      .kds-voice {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.6rem;
        margin: 0 0 0.6rem;
      }

      .kds-voice__btn {
        display: inline-flex;
        align-items: center;
        gap: 0.35rem;
        min-height: 2.5rem;
        padding: 0 0.8rem;
        border: 1px solid var(--color-border);
        border-radius: 0.75rem;
        background: var(--color-surface);
        color: var(--color-text-secondary);
        font-size: 0.82rem;
        font-weight: 700;
        cursor: pointer;
      }

      .kds-voice__btn.is-on {
        border-color: var(--color-primary);
        color: var(--vx-primary-text, var(--color-primary));
      }

      .kds-voice__source {
        display: inline-flex;
        align-items: center;
        padding: 0.2rem 0.55rem;
        border-radius: 9999px;
        border: 1px solid var(--color-border);
        background: var(--color-surface);
        color: var(--color-text-secondary);
        font-size: 0.75rem;
        font-weight: 600;
      }

      .kds-voice__notice {
        flex: 1 1 12rem;
        min-width: 0;
        font-size: 0.82rem;
        font-weight: 600;
        color: var(--color-text-primary);
      }
    `,
  ],
})
export class KdsVoiceBarComponent {
  readonly voice = inject(KdsVoiceService);
  private readonly stations = inject(KdsStationsService);
  private readonly preferences = inject(KdsVoicePreferencesService, { optional: true });

  /** Indica qué voz se está usando en esta pantalla cuando la voz está encendida. */
  readonly activeSourceChip = computed(() => {
    if (!this.voice.enabled()) return null;
    const source = this.voice.activeSource?.();
    if (!source) return null;
    const label = activeVoiceSourceLabel(source);
    return this.preferences?.mode() === 'auto' ? `Automática · ${label}` : label;
  });

  /** Sin estación la voz calla, porque no sabe qué tickets son suyos: se dice. */
  readonly message = computed(() => {
    if (!this.voice.enabled()) return null;
    if (this.stations.selectedStationId() == null && !this.stations.isLoading()) {
      return 'La voz no puede anunciar porque no hay una estación de cocina cargada. Recarga el tablero.';
    }
    return this.voice.notice()?.message ?? null;
  });
}
