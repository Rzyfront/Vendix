import { Injectable, Injector, inject } from '@angular/core';
import { StoreSettingsFacade } from '../../store/store-settings/store-settings.facade';
import type { PaymentVoiceService } from './payment-voice.service';
import { isPaymentVoiceSignal } from './payment-voice.types';

/**
 * QUI-1465 — recibe los avisos en vivo y carga la voz de los pagos solo en las
 * tiendas que la usan: las demás no la descargan.
 */
@Injectable({ providedIn: 'root' })
export class PaymentVoiceBridgeService {
  private readonly injector = inject(Injector);
  private readonly settings = inject(StoreSettingsFacade);
  private service: Promise<PaymentVoiceService> | null = null;

  /** Con la voz encendida se carga al conectar: el primer toque ya deja listo el sonido. */
  arm(): void {
    if (this.settings.settings()?.payment_voice?.enabled) {
      void this.load().then(
        (voice) => voice.prepare(),
        () => undefined,
      );
    }
  }

  /** `true` si el mensaje era de voz: no es un aviso de la campana. */
  receive(data: unknown): boolean {
    if (!isPaymentVoiceSignal(data)) return false;
    void this.load().then(
      (voice) => voice.receive(data),
      () => undefined,
    );
    return true;
  }

  private load(): Promise<PaymentVoiceService> {
    this.service ??= import('./payment-voice.service').then((m) => this.injector.get(m.PaymentVoiceService));
    // Una descarga fallida se vuelve a intentar con el siguiente pago.
    this.service.catch(() => (this.service = null));
    return this.service;
  }
}
