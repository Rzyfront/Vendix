import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  IconComponent,
  SettingToggleComponent,
} from '../../../../../../shared/components';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import type { PaymentVoiceSettings } from '../../../../../../core/models/store-settings.interface';
import { BrowserSpeechService } from '../../../../../../core/services/browser-speech.service';
import { PaymentVoicePreferencesService } from '../../../../../../core/services/payment-voice/payment-voice-preferences.service';
import { PaymentVoiceService } from '../../../../../../core/services/payment-voice/payment-voice.service';
import { MAX_DEVICE_VOICE_RATE, MIN_DEVICE_VOICE_RATE } from '../../../../../../core/services/voice-readout.types';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { StoreSettingsService } from '../../../settings/general/services/store-settings.service';

type Detail = NonNullable<PaymentVoiceSettings['detail']>;
type Switch = 'enabled' | 'announce_confirmed' | 'announce_repeated' | 'announce_review';

interface DetailOption {
  id: Detail;
  label: string;
  /** Lo que dice «Probar»: un ejemplo inventado con la misma forma del anuncio real. */
  example: string;
}

export const VOICE_DETAILS: readonly DetailOption[] = [
  { id: 'amount', label: 'Solo el valor', example: 'Pago confirmado: cuarenta y cinco mil pesos' },
  { id: 'bank', label: 'Valor y banco', example: 'Pago confirmado: cuarenta y cinco mil pesos, por Nequi' },
  { id: 'table', label: 'Valor, banco y mesa', example: 'Pago confirmado: cuarenta y cinco mil pesos, por Nequi. Mesa 12' },
  {
    id: 'customer',
    label: 'Valor, banco, mesa y cliente',
    example: 'Pago confirmado: cuarenta y cinco mil pesos, por Nequi. Mesa 12. De Andrea',
  },
];

/** QUI-1465 — pestaña «Voz» de Pagos: qué anuncia la tienda y cómo suena en este equipo. */
@Component({
  selector: 'app-payment-voice-page',
  standalone: true,
  imports: [
    FormsModule,
    AlertBannerComponent,
    ButtonComponent,
    CardComponent,
    IconComponent,
    SettingToggleComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './payment-voice-page.component.html',
})
export class PaymentVoicePageComponent {
  private readonly auth = inject(AuthFacade);
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly settingsApi = inject(StoreSettingsService);
  private readonly toast = inject(ToastService);
  private readonly voice = inject(PaymentVoiceService);
  readonly speech = inject(BrowserSpeechService);
  readonly preferences = inject(PaymentVoicePreferencesService);

  readonly details = VOICE_DETAILS;
  readonly minRate = MIN_DEVICE_VOICE_RATE;
  readonly maxRate = MAX_DEVICE_VOICE_RATE;

  readonly canEdit = computed(() => this.auth.hasPermission('store:settings:update'));
  /** Lo que se está guardando; al terminar manda lo que quedó en la tienda. */
  private readonly pending = signal<PaymentVoiceSettings | null>(null);
  readonly saving = computed(() => this.pending() !== null);

  /** Ausente: apagada, solo el valor, y con los tres avisos encendidos. */
  readonly store = computed(() => {
    const saved = { ...this.storeSettings.settings()?.payment_voice, ...this.pending() };
    return {
      enabled: saved.enabled === true,
      detail: saved.detail ?? ('amount' as Detail),
      announce_confirmed: saved.announce_confirmed !== false,
      announce_repeated: saved.announce_repeated !== false,
      announce_review: saved.announce_review !== false,
    };
  });

  readonly testing = this.voice.testing;
  readonly testNotice = signal<string | null>(null);
  readonly voiceURI = computed(() => this.speech.resolveVoice(this.preferences.current().voiceURI)?.voiceURI ?? '');
  /** Sin voz en español (o sin lectura en voz) el equipo hace el tono y muestra el texto. */
  readonly noVoice = computed(
    () => !this.speech.supported() || (this.speech.voicesLoaded() && !this.speech.hasSpanishVoices()),
  );

  toggle(key: Switch, value: boolean): void {
    if (value !== this.store()[key]) void this.save({ [key]: value });
  }

  selectDetail(detail: Detail): void {
    if (detail !== this.store().detail) void this.save({ detail });
  }

  private async save(change: PaymentVoiceSettings): Promise<void> {
    if (!this.canEdit() || this.saving()) return;
    this.pending.set(change);
    try {
      await firstValueFrom(this.settingsApi.saveSettingsNow({ payment_voice: change }));
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error));
    } finally {
      this.pending.set(null);
    }
  }

  onVoice(event: Event): void {
    this.preferences.update({ voiceURI: (event.target as HTMLSelectElement).value || null });
  }

  onRange(key: 'rate' | 'volume', event: Event): void {
    this.preferences.update({ [key]: Number((event.target as HTMLInputElement).value) });
  }

  /** Llamar desde el toque: así el navegador deja sonar. */
  async test(): Promise<void> {
    this.testNotice.set(null);
    const example = VOICE_DETAILS.find((option) => option.id === this.store().detail) ?? VOICE_DETAILS[0];
    const outcome = await this.voice.test(example.example);
    if (outcome !== 'spoken') this.testNotice.set(example.example);
  }
}
