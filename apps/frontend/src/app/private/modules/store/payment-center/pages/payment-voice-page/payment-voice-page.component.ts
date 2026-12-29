import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  AlertBannerComponent,
  CardComponent,
  IconComponent,
  SettingToggleComponent,
} from '../../../../../../shared/components';
import { PaymentVoiceDeviceComponent } from '../../../../../../shared/components/payment-voice-device/payment-voice-device.component';
import { VOICE_DETAILS } from '../../../../../../shared/components/payment-voice-device/payment-voice-details';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import type { PaymentVoiceSettings } from '../../../../../../core/models/store-settings.interface';
import { PAYMENT_VOICE_PERMISSION } from '../../../../../../core/services/payment-voice/payment-voice.types';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { StoreSettingsService } from '../../../settings/general/services/store-settings.service';

type Detail = NonNullable<PaymentVoiceSettings['detail']>;
type Switch = 'enabled' | 'announce_confirmed' | 'announce_unverified' | 'announce_repeated' | 'announce_review';

/** Los avisos de pago repetido y por revisar los detecta QUI-1462, ya unido: suenan y se pueden apagar. */
const REVIEW_ANNOUNCEMENTS_READY: boolean = true;

/** QUI-1465 — pestaña «Voz» de Pagos: qué anuncia la tienda y cómo suena en este equipo. */
@Component({
  selector: 'app-payment-voice-page',
  standalone: true,
  imports: [
    FormsModule,
    AlertBannerComponent,
    CardComponent,
    IconComponent,
    PaymentVoiceDeviceComponent,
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

  readonly details = VOICE_DETAILS;
  readonly reviewReady = REVIEW_ANNOUNCEMENTS_READY;

  readonly canEdit = computed(() => this.auth.hasPermission('store:settings:update'));
  readonly canHear = computed(() => this.auth.hasPermission(PAYMENT_VOICE_PERMISSION));
  /** Lo que se está guardando; al terminar manda lo que quedó en la tienda. */
  private readonly pending = signal<PaymentVoiceSettings | null>(null);
  readonly saving = computed(() => this.pending() !== null);

  /** Ausente: apagada, solo el valor, y con todos los avisos encendidos. */
  readonly store = computed(() => {
    const saved = { ...this.storeSettings.settings()?.payment_voice, ...this.pending() };
    return {
      enabled: saved.enabled === true,
      detail: saved.detail ?? ('amount' as Detail),
      announce_confirmed: saved.announce_confirmed !== false,
      // Sin elegir: lo mismo que la tienda tenía para los pagos confirmados.
      announce_unverified: saved.announce_unverified ?? saved.announce_confirmed !== false,
      announce_repeated: saved.announce_repeated !== false,
      announce_review: saved.announce_review !== false,
    };
  });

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
}
