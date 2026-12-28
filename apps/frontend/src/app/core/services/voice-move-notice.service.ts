import { Injectable, Injector, inject } from '@angular/core';

import { ToastService } from '../../shared/components/toast/toast.service';
import { PanelVoicePreferencesService } from './panel-voice-preferences.service';
import { VOICE_COST_MESSAGE, type VoiceUsage, VoiceUsageService, voiceBalanceMessage } from './voice-usage.service';

const TITLE = 'Ahora habla la voz del dispositivo';

/**
 * QUI-1466 · Avisa una sola vez, cuando la persona usa la voz, que ahora habla
 * la del dispositivo. Volver a la de Vendix es un toque, con su gasto a la vista.
 */
@Injectable({ providedIn: 'root' })
export class VoiceMoveNoticeService {
  private readonly preferences = inject(PanelVoicePreferencesService);
  private readonly injector = inject(Injector);
  private readonly toast = inject(ToastService);

  async tellOnce(): Promise<void> {
    if (!this.preferences.moved()) return;
    this.preferences.acknowledgeMove();
    const usage = await this.readUsage();
    const canPay = !usage || (usage.enabled && (usage.cap === null || usage.used < usage.cap));
    this.toast.show({
      title: TITLE,
      description: canPay
        ? `Es gratis. La Voz de Vendix gasta saldo de IA. ${VOICE_COST_MESSAGE} ${voiceBalanceMessage(usage)}`
        : 'Es gratis y no gasta saldo de IA.',
      variant: 'info',
      duration: canPay ? 0 : 6000,
      ...(canPay && {
        action: {
          label: 'Usar la Voz de Vendix',
          onClick: () => {
            this.preferences.setMode('vendix');
            const shown = this.toast.toasts().find((item) => item.title === TITLE);
            if (shown) this.toast.dismiss(shown.id);
          },
        },
      }),
    });
  }

  /** El saldo solo se pide si hay que avisar; sin él, el aviso sale igual. */
  private async readUsage(): Promise<VoiceUsage | null> {
    try {
      return await this.injector.get(VoiceUsageService).load();
    } catch {
      return null;
    }
  }
}
