import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { KdsVoiceService } from '../../services/kds-voice.service';

/**
 * QUI-1272 — botón de voz del tablero y, si algo le impide sonar, el motivo.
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
        @if (voice.enabled() && voice.notice(); as notice) {
          <span class="kds-voice__notice" role="status">{{ notice.message }}</span>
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
        color: var(--color-primary);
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
}
