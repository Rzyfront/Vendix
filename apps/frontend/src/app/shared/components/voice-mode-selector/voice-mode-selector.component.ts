import {
  ChangeDetectionStrategy,
  Component,
  Injector,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { ButtonComponent } from '../button/button.component';
import { IconComponent } from '../icon/icon.component';
import { BrowserSpeechService } from '../../../core/services/browser-speech.service';
import {
  MAX_DEVICE_VOICE_RATE,
  MIN_DEVICE_VOICE_RATE,
  ONLINE_VOICE_NOTICE,
  UNSUPPORTED_BROWSER_SPEECH_MESSAGE,
  VOICE_MODE_OPTIONS,
  spanishVoiceSteps,
  voiceInUseLabel,
  voiceModeLabel,
  type ActiveVoiceSource,
  type VoiceReadoutMode,
} from '../../../core/services/voice-readout.types';
import {
  VoiceUsageService,
  hasVoiceBalance,
  voiceBalanceMessage,
  voiceCostMessage,
  type VoiceUsage,
} from '../../../core/services/voice-usage.service';

/**
 * QUI-1298 — selector reutilizable de modo de voz para todo módulo del panel
 * que hable (KDS, Vex, Vexi del panel y módulos futuros).
 *
 * Explica cada modo en una frase (habla de minutos del plan, nunca de dinero) y,
 * antes de activar uno que gasta, dice cuánto gasta y cuánto queda (QUI-1466). Lista voces en español (instaladas y español latino primero, avisando las que
 * requieren internet), ofrece velocidad, volumen y botón «Probar voz».
 */
@Component({
  selector: 'app-voice-mode-selector',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="vms" data-testid="voice-mode-selector">
      <div
        class="vms__modes"
        role="radiogroup"
        [attr.aria-label]="ariaLabel()"
      >
        @for (option of modeOptions; track option.id) {
          <button
            type="button"
            role="radio"
            class="vms__mode"
            [class.is-selected]="mode() === option.id"
            [attr.aria-checked]="mode() === option.id"
            [attr.data-testid]="'voice-mode-' + option.id"
            (click)="selectMode(option.id)"
          >
            <span class="vms__mode-head">
              <span class="vms__radio-dot" aria-hidden="true"></span>
              <span class="vms__mode-title">{{ option.label }}</span>
            </span>
            <span class="vms__mode-desc">{{ option.description }}</span>
          </button>
        }
      </div>

      @if (asking()) {
        <div class="vms__alert" role="alert" data-testid="voice-cost-confirm">
          <app-icon name="alert-triangle" [size]="16" />
          <div class="vms__alert-body">
            <p><strong>Esta voz gasta saldo de IA.</strong> {{ costMessage() }}</p>
            <p>{{ balance() ?? 'Mirando cuánto saldo queda…' }}</p>
            <div class="vms__actions">
              <app-button
                variant="primary"
                size="sm"
                [disabled]="!canActivate()"
                (clicked)="activate()"
              >
                Activar
              </app-button>
              @if (balanceUnread()) {
                <app-button variant="outline" size="sm" (clicked)="retryBalance()">
                  Reintentar
                </app-button>
              }
              <app-button variant="outline" size="sm" (clicked)="asking.set(null)">
                Seguir gratis
              </app-button>
            </div>
          </div>
        </div>
      }

      @if (activeSource(); as source) {
        <div class="vms__active" role="status" data-testid="voice-active-source">
          <app-icon name="volume-2" [size]="14" />
          <span>Usando ahora: <strong>{{ inUse(source) }}</strong></span>
        </div>
      }

      @if (inherited() !== null) {
        <div class="vms__active" data-testid="voice-store-choice">
          @if (inherited()) {
            <span>Es la voz elegida para toda la tienda.</span>
          } @else {
            <span>
              Este equipo tiene su propia voz.
              @if (storeModeLabel(); as label) {
                La de la tienda es «{{ label }}».
              }
            </span>
            <app-button variant="ghost" size="sm" (clicked)="useStore()">
              Usar la de la tienda
            </app-button>
          }
        </div>
      }

      @if (usesDeviceVoice()) {
        <div class="vms__device-panel" data-testid="voice-device-controls">
          @if (!browserSpeech.supported()) {
            <div class="vms__alert" role="alert">
              <app-icon name="alert-triangle" [size]="16" />
              <div class="vms__alert-body">
                <p>{{ unsupportedMessage }}</p>
              </div>
            </div>
          } @else if (browserSpeech.voicesLoaded() && !browserSpeech.hasSpanishVoices()) {
            <div class="vms__alert" role="alert" data-testid="voice-no-spanish-alert">
              <app-icon name="alert-triangle" [size]="16" />
              <div class="vms__alert-body">
                <p>Este equipo no tiene una voz en español. Instálala así:</p>
                <p>{{ installSteps }}</p>
                <p>Después cierra y vuelve a abrir el navegador.</p>
              </div>
            </div>
          } @else {
            <div class="vms__field">
              <label class="vms__label" [attr.for]="selectId()">
                Voz en español de este equipo
              </label>
              <select
                [id]="selectId()"
                class="vms__select"
                [value]="effectiveVoiceURI()"
                (change)="onVoiceSelect($event)"
              >
                <!-- Cada opción se marca sola: el value del select se aplica antes de crear las opciones. -->
                @for (v of browserSpeech.voices(); track v.voiceURI) {
                  <option [value]="v.voiceURI" [selected]="v.voiceURI === effectiveVoiceURI()">
                    {{ v.name }} ({{ v.lang }}){{ v.localService ? '' : ' · Requiere internet' }}
                  </option>
                }
              </select>
              @if (selectedVoiceOnline()) {
                <p class="vms__online-note" role="note" data-testid="voice-online-warning">
                  <app-icon name="wifi" [size]="14" />
                  <span>{{ onlineVoiceNotice }}</span>
                </p>
              }
            </div>

            <div class="vms__slider-row">
              <label class="vms__label" [attr.for]="rateId()">
                Velocidad ({{ rate().toFixed(1) }}x)
              </label>
              <input
                [id]="rateId()"
                class="vms__range"
                type="range"
                [min]="minRate"
                [max]="maxRate"
                step="0.1"
                [value]="rate()"
                (input)="onRateInput($event)"
              />
            </div>
          }
        </div>
      }

      @if (showVolume()) {
        <div class="vms__slider-row">
          <label class="vms__label" [attr.for]="volumeId()">
            Volumen ({{ volume() }} %)
          </label>
          <input
            [id]="volumeId()"
            class="vms__range"
            type="range"
            min="0"
            max="100"
            step="5"
            [value]="volume()"
            (input)="onVolumeInput($event)"
          />
        </div>
      }

      @if (showTestButton()) {
        <div class="vms__actions">
          <app-button
            variant="outline"
            size="sm"
            [loading]="testing()"
            [disabled]="testDisabled()"
            (clicked)="onTest()"
          >
            <app-icon slot="icon" name="volume-2" [size]="14" />
            Probar voz
          </app-button>
          @if (notice(); as text) {
            <span class="vms__notice" role="status">{{ text }}</span>
          }
        </div>
      } @else if (notice(); as text) {
        <p class="vms__notice" role="status">{{ text }}</p>
      }
    </div>
  `,
  styles: [
    `
      .vms {
        display: flex;
        flex-direction: column;
        gap: 0.85rem;
      }

      .vms__modes {
        display: grid;
        grid-template-columns: 1fr;
        gap: 0.55rem;
      }

      @media (min-width: 640px) {
        .vms__modes {
          grid-template-columns: repeat(3, minmax(0, 1fr));
        }
      }

      .vms__mode {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 0.35rem;
        padding: 0.75rem 0.85rem;
        border-radius: 0.75rem;
        border: 1px solid var(--color-border);
        background: var(--color-surface);
        color: var(--color-text-primary);
        text-align: left;
        cursor: pointer;
        transition: border-color 150ms ease, background-color 150ms ease;
      }

      .vms__mode:hover {
        border-color: var(--color-primary);
      }

      .vms__mode.is-selected {
        border-color: var(--color-primary);
        background: rgba(var(--color-primary-rgb), 0.06);
      }

      .vms__mode-head {
        display: inline-flex;
        align-items: center;
        gap: 0.45rem;
      }

      .vms__radio-dot {
        width: 0.9rem;
        height: 0.9rem;
        border-radius: 9999px;
        border: 2px solid var(--color-border);
        background: var(--color-surface);
        flex-shrink: 0;
      }

      .vms__mode.is-selected .vms__radio-dot {
        border-color: var(--color-primary);
        box-shadow: inset 0 0 0 3px var(--color-primary);
      }

      .vms__mode-title {
        font-size: 0.88rem;
        font-weight: 600;
      }

      .vms__mode-desc {
        font-size: 0.78rem;
        line-height: 1.35;
        color: var(--color-text-secondary);
      }

      .vms__active {
        display: inline-flex;
        align-items: center;
        gap: 0.4rem;
        font-size: 0.8rem;
        color: var(--color-text-secondary);
      }

      .vms__device-panel {
        display: flex;
        flex-direction: column;
        gap: 0.75rem;
        padding: 0.75rem 0.85rem;
        border-radius: 0.75rem;
        border: 1px solid var(--color-border);
        background: var(--color-background);
      }

      .vms__field {
        display: flex;
        flex-direction: column;
        gap: 0.35rem;
      }

      .vms__label {
        font-size: 0.82rem;
        font-weight: 500;
        color: var(--color-text-primary);
      }

      .vms__select {
        width: 100%;
        min-height: 2.35rem;
        padding: 0.45rem 0.65rem;
        border-radius: 0.5rem;
        border: 1px solid var(--color-border);
        background: var(--color-surface);
        color: var(--color-text-primary);
        font-size: 0.85rem;
      }

      .vms__online-note {
        display: flex;
        align-items: flex-start;
        gap: 0.4rem;
        margin: 0.15rem 0 0;
        font-size: 0.76rem;
        color: var(--color-text-secondary);
      }

      .vms__alert {
        display: flex;
        align-items: flex-start;
        gap: 0.6rem;
        padding: 0.65rem 0.75rem;
        border-radius: 0.6rem;
        border: 1px solid var(--color-warning);
        background: rgba(var(--color-warning-rgb), 0.08);
        color: var(--color-text-primary);
        font-size: 0.82rem;
      }

      .vms__alert-body {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 0.5rem;
      }

      .vms__alert-body p {
        margin: 0;
      }

      .vms__slider-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 0.5rem 1rem;
      }

      .vms__range {
        width: min(14rem, 100%);
        accent-color: var(--color-primary);
      }

      .vms__actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.65rem;
      }

      .vms__notice {
        margin: 0;
        font-size: 0.82rem;
        color: var(--color-text-secondary);
      }
    `,
  ],
})
export class VoiceModeSelectorComponent {
  readonly browserSpeech = inject(BrowserSpeechService);

  private static nextUid = 0;
  private readonly uid = ++VoiceModeSelectorComponent.nextUid;

  readonly mode = input.required<VoiceReadoutMode>();
  readonly voiceURI = input<string | null>(null);
  readonly rate = input<number>(1);
  readonly volume = input<number>(80);
  readonly showVolume = input<boolean>(true);
  readonly showTestButton = input<boolean>(true);
  /** Voz y velocidad del equipo; se quita al elegir la de toda la tienda. */
  readonly showDeviceControls = input<boolean>(true);
  /** ¿Usa la de la tienda? `null` = aquí no aplica. */
  readonly inherited = input<boolean | null>(null);
  /** La voz de toda la tienda, para decir cuál es y si gasta antes de volver a ella. */
  readonly storeMode = input<VoiceReadoutMode | null>(null);
  readonly testing = input<boolean>(false);
  readonly activeSource = input<ActiveVoiceSource | null>(null);
  readonly notice = input<string | null>(null);
  readonly ariaLabel = input<string>('Modo de voz');

  readonly modeChange = output<VoiceReadoutMode>();
  readonly voiceURIChange = output<string | null>();
  readonly rateChange = output<number>();
  readonly volumeChange = output<number>();
  readonly testRequested = output<void>();
  readonly useStoreRequested = output<void>();

  private readonly injector = inject(Injector);
  /** Voz que gasta y espera el sí de la persona: una de las opciones o la de la tienda. */
  protected readonly asking = signal<VoiceReadoutMode | 'store' | null>(null);
  /** `undefined` mientras se lee; `null` si no se pudo leer. */
  private readonly usage = signal<VoiceUsage | null | undefined>(undefined);
  protected readonly balance = computed(() => {
    const usage = this.usage();
    return usage === undefined ? null : voiceBalanceMessage(usage);
  });
  protected readonly balanceUnread = computed(() => this.usage() === null);
  protected readonly canActivate = computed(() => {
    const usage = this.usage();
    if (usage === undefined) return false;
    const asked = this.asking();
    const mode = asked === 'store' ? this.storeMode() : asked;
    // Sin saldo la Automática todavía habla, con la del dispositivo.
    return mode === 'auto' ? usage?.enabled !== false : hasVoiceBalance(usage);
  });
  protected readonly storeModeLabel = computed(() => {
    const mode = this.storeMode();
    return mode && voiceModeLabel(mode);
  });

  readonly modeOptions = VOICE_MODE_OPTIONS;
  readonly minRate = MIN_DEVICE_VOICE_RATE;
  readonly maxRate = MAX_DEVICE_VOICE_RATE;
  protected readonly costMessage = computed(() => voiceCostMessage(this.usage()));
  readonly installSteps = spanishVoiceSteps(navigator.userAgent, navigator.maxTouchPoints);
  readonly unsupportedMessage = UNSUPPORTED_BROWSER_SPEECH_MESSAGE;
  readonly onlineVoiceNotice = ONLINE_VOICE_NOTICE;

  readonly selectId = computed(() => `vms-voice-${this.uid}`);
  readonly rateId = computed(() => `vms-rate-${this.uid}`);
  readonly volumeId = computed(() => `vms-volume-${this.uid}`);

  readonly usesDeviceVoice = computed(
    () => this.showDeviceControls() && this.mode() !== 'vendix',
  );

  readonly resolvedVoice = computed(() =>
    this.browserSpeech.resolveVoice(this.voiceURI()),
  );

  readonly effectiveVoiceURI = computed(
    () => this.resolvedVoice()?.voiceURI ?? '',
  );

  readonly selectedVoiceOnline = computed(() => {
    const chosen = this.resolvedVoice();
    return chosen !== null && !chosen.localService;
  });

  readonly testDisabled = computed(
    () =>
      this.mode() === 'device' &&
      (!this.browserSpeech.supported() ||
        (this.browserSpeech.voicesLoaded() &&
          !this.browserSpeech.hasSpanishVoices())),
  );

  protected inUse(source: ActiveVoiceSource): string {
    return voiceInUseLabel(this.mode(), source);
  }

  selectMode(mode: VoiceReadoutMode): void {
    this.browserSpeech.unlock();
    this.asking.set(null);
    if (mode === this.mode()) {
      // Tocar la que hereda de la tienda la deja fija en este equipo.
      if (this.inherited()) this.modeChange.emit(mode);
      return;
    }
    if (this.mode() === 'device') void this.askBeforeSpending(mode);
    else this.modeChange.emit(mode);
  }

  /** Volver a la de la tienda también pregunta si se pasa de la gratis a una que gasta. */
  protected useStore(): void {
    this.browserSpeech.unlock();
    this.asking.set(null);
    if (this.mode() === 'device' && this.storeMode() !== 'device') void this.askBeforeSpending('store');
    else this.useStoreRequested.emit();
  }

  protected activate(): void {
    const mode = this.asking();
    this.asking.set(null);
    if (mode === 'store') this.useStoreRequested.emit();
    else if (mode) this.modeChange.emit(mode);
  }

  protected retryBalance(): void {
    const mode = this.asking();
    if (mode) void this.askBeforeSpending(mode);
  }

  private async askBeforeSpending(mode: VoiceReadoutMode | 'store'): Promise<void> {
    this.usage.set(undefined);
    this.asking.set(mode);
    this.usage.set(await this.injector.get(VoiceUsageService).load());
  }

  onVoiceSelect(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    this.voiceURIChange.emit(value || null);
  }

  onRateInput(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(value)) this.rateChange.emit(value);
  }

  onVolumeInput(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(value)) this.volumeChange.emit(value);
  }

  onTest(): void {
    this.browserSpeech.unlock();
    this.testRequested.emit();
  }
}
