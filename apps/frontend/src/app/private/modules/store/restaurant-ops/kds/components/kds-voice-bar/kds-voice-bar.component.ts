import { ChangeDetectionStrategy, Component, Injector, computed, inject, signal } from '@angular/core';
import { voiceInUseLabel } from '../../../../../../../core/services/voice-readout.types';
import {
  VoiceUsageService,
  hasVoiceBalance,
  voiceBalanceMessage,
  voiceCostMessage,
} from '../../../../../../../core/services/voice-usage.service';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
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
  imports: [ButtonComponent, IconComponent],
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
      @if (voice.enabled() && preferences?.moved()) {
        <div class="kds-voice" role="status" data-testid="kds-voice-moved">
          <span class="kds-voice__notice">
            Ahora habla la voz del dispositivo: es gratis.
            @if (cost(); as text) {
              {{ text }}
            }
          </span>
          @if (canActivate()) {
            <app-button variant="outline" size="sm" (clicked)="voice.setMode('vendix')">
              Activar la Voz de Vendix
            </app-button>
          } @else if (!cost()) {
            <app-button variant="outline" size="sm" (clicked)="askCost()">
              Volver a la Voz de Vendix
            </app-button>
          }
          <app-button variant="ghost" size="sm" (clicked)="preferences?.acknowledgeMove()">
            Entendido
          </app-button>
        </div>
      }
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
  protected readonly preferences = inject(KdsVoicePreferencesService, { optional: true });
  private readonly injector = inject(Injector);

  /** Lo que gasta la Voz de Vendix, antes de volver a activarla. */
  protected readonly cost = signal<string | null>(null);
  /** Ya se vio el gasto y la Voz de Vendix sonaría: el plan la incluye y queda saldo. */
  protected readonly canActivate = signal(false);

  protected async askCost(): Promise<void> {
    const usage = await this.injector.get(VoiceUsageService).load();
    this.cost.set(`${voiceCostMessage(usage)} ${voiceBalanceMessage(usage)}`);
    this.canActivate.set(hasVoiceBalance(usage));
  }

  /** Indica qué voz se está usando en esta pantalla cuando la voz está encendida. */
  readonly activeSourceChip = computed(() => {
    if (!this.voice.enabled()) return null;
    const source = this.voice.activeSource?.();
    if (!source) return null;
    return voiceInUseLabel(this.preferences?.mode() ?? source, source);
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
