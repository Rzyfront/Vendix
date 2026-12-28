import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { BrowserSpeechService } from '../../../core/services/browser-speech.service';
import { PaymentVoicePreferencesService } from '../../../core/services/payment-voice/payment-voice-preferences.service';
import { PaymentVoiceService } from '../../../core/services/payment-voice/payment-voice.service';
import { MAX_DEVICE_VOICE_RATE, MIN_DEVICE_VOICE_RATE } from '../../../core/services/voice-readout.types';
import { StoreSettingsFacade } from '../../../core/store/store-settings/store-settings.facade';
import { AlertBannerComponent } from '../alert-banner/alert-banner.component';
import { ButtonComponent } from '../button/button.component';
import { IconComponent } from '../icon/icon.component';
import { SettingToggleComponent } from '../setting-toggle/setting-toggle.component';
import { VOICE_DETAILS } from './payment-voice-details';

/**
 * QUI-1465 — cómo suenan los pagos en ESTE equipo. Está en Pagos → Voz y en
 * «Mi perfil»: el cajero lo ajusta sin permiso para ver los pagos de la tienda.
 */
@Component({
  selector: 'app-payment-voice-device',
  standalone: true,
  host: { class: 'block' },
  imports: [FormsModule, AlertBannerComponent, ButtonComponent, IconComponent, SettingToggleComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './payment-voice-device.component.html',
})
export class PaymentVoiceDeviceComponent {
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly voice = inject(PaymentVoiceService);
  readonly speech = inject(BrowserSpeechService);
  readonly preferences = inject(PaymentVoicePreferencesService);

  readonly minRate = MIN_DEVICE_VOICE_RATE;
  readonly maxRate = MAX_DEVICE_VOICE_RATE;
  private readonly store = computed(() => this.storeSettings.settings()?.payment_voice);
  readonly storeEnabled = computed(() => this.store()?.enabled === true);

  readonly testing = this.voice.testing;
  readonly testNotice = signal<string | null>(null);
  readonly voiceURI = computed(() => this.speech.resolveVoice(this.preferences.current().voiceURI)?.voiceURI ?? '');
  /** Sin voz en español (o sin lectura en voz) el equipo hace el tono y muestra el texto. */
  readonly noVoice = computed(
    () => !this.speech.supported() || (this.speech.voicesLoaded() && !this.speech.hasSpanishVoices()),
  );

  onVoice(event: Event): void {
    this.preferences.update({ voiceURI: (event.target as HTMLSelectElement).value || null });
  }

  onRange(key: 'rate' | 'volume', event: Event): void {
    this.preferences.update({ [key]: Number((event.target as HTMLInputElement).value) });
  }

  /** Llamar desde el toque: así el navegador deja sonar. */
  async test(): Promise<void> {
    this.testNotice.set(null);
    const example = (VOICE_DETAILS.find((option) => option.id === this.store()?.detail) ?? VOICE_DETAILS[0]).example;
    const outcome = await this.voice.test(example);
    if (outcome !== 'spoken') this.testNotice.set(example);
  }
}
