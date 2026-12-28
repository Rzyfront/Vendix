import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { firstValueFrom, timeout } from 'rxjs';
import { environment } from '../../../../environments/environment';
import { AuthFacade } from '../../store/auth/auth.facade';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { BrowserSpeechService } from '../browser-speech.service';
import { SpokenQueueService, type SpokenOutcome } from '../spoken-queue.service';
import { ChargedHereService } from './charged-here.service';
import { PaymentToneService } from './payment-tone.service';
import { PaymentVoicePreferencesService } from './payment-voice-preferences.service';
import {
  PAYMENT_VOICE_PERMISSION,
  type PaymentVoiceClaimResult,
  type PaymentVoiceClaimRole,
  type PaymentVoiceSignal,
  type PaymentVoiceTone,
} from './payment-voice.types';

/** El equipo que cobró o confirmó pide el anuncio primero; los demás esperan esto. */
export const OPEN_REGISTER_DELAY_MS = 3_000;
/** Un pago más viejo ya no se dice. Mismo tope del servidor. */
const MAX_AGE_MS = 2 * 60_000;
/** Con el sonido bloqueado se guardan los últimos, no todo lo perdido. */
const MAX_HELD = 3;
const CLAIM_TIMEOUT_MS = 10_000;

interface Received {
  signal: PaymentVoiceSignal;
  at: number;
}

/**
 * QUI-1465 — dice en voz alta los pagos que le tocan a este equipo: los que se
 * cobraron aquí, los de su caja abierta o, si se activó, los de toda la tienda.
 * El servidor decide quién habla, así dos pestañas o dos equipos no lo repiten.
 * Solo usa la voz del equipo: no gasta IA.
 */
@Injectable({ providedIn: 'root' })
export class PaymentVoiceService {
  private readonly http = inject(HttpClient);
  private readonly speech = inject(BrowserSpeechService);
  private readonly spoken = inject(SpokenQueueService);
  private readonly tones = inject(PaymentToneService);
  private readonly here = inject(ChargedHereService);
  private readonly preferences = inject(PaymentVoicePreferencesService);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthFacade);

  private held: Received[] = [];
  /** Aviso «Toca la pantalla…»: fijo hasta el primer toque. */
  private touchNotice: string | null = null;
  private askingRegister = false;
  private waitingForTouch = false;
  /** Se reclaman de a uno: los pagos seguidos se dicen en orden. */
  private claims: Promise<void> = Promise.resolve();

  private readonly _testing = signal(false);
  readonly testing = this._testing.asReadonly();

  constructor() {
    this.waitForTouch();
  }

  /**
   * Al conectar. El televisor recién recargado pide el toque enseguida: si espera
   * al primer pago, lo pierde.
   */
  prepare(): void {
    if (this.listens() && this.preferences.current().announceAll && this.speech.needsUserGesture()) {
      this.askForTouch();
    }
  }

  receive(signal: PaymentVoiceSignal): void {
    if (!this.listens()) return;
    const received = { signal, at: Date.now() };
    if (!this.speech.needsUserGesture()) {
      this.attendWhenKnown(received);
      return;
    }
    // Sin un toque el navegador no deja sonar. No se reclama: otra pestaña o la
    // caja abierta todavía pueden decirlo.
    this.held = [...this.held, received].slice(-MAX_HELD);
    this.waitForTouch();
    if (this.chargedHere(signal) || this.requestedByMe(signal) || this.preferences.current().announceAll) {
      this.askForTouch();
    } else {
      void this.askForTouchAtTheRegister();
    }
  }

  /** «Probar»: llamar desde el toque del botón. */
  async test(text: string): Promise<SpokenOutcome> {
    this.speech.unlock();
    this.tones.unlock();
    this._testing.set(true);
    try {
      return await this.say(text, 'confirmed');
    } finally {
      this._testing.set(false);
    }
  }

  /** Con un cobro en curso en este equipo, primero se sabe si el pago es ese. */
  private attendWhenKnown(received: Received): void {
    const settled = this.chargedHere(received.signal) ? null : this.here.settled();
    if (settled) void settled.then(() => this.attend(received));
    else this.attend(received);
  }

  private attend(received: Received): void {
    if (this.chargedHere(received.signal)) {
      this.enqueue(received, ['origin', ...this.everything()]);
    } else if (this.requestedByMe(received.signal)) {
      // Puede tener Vendix abierto en otro equipo: primero habla el que confirmó.
      setTimeout(() => this.enqueue(received, ['origin', ...this.everything()]), OPEN_REGISTER_DELAY_MS);
    } else if (this.preferences.current().announceAll) {
      this.enqueue(received, ['announce_all']);
    } else {
      setTimeout(() => this.enqueue(received, ['open_register']), OPEN_REGISTER_DELAY_MS);
    }
  }

  /** Este equipo suena y su usuario puede oír pagos. */
  private listens(): boolean {
    return this.preferences.current().enabled && this.auth.hasPermission(PAYMENT_VOICE_PERMISSION);
  }

  private askForTouch(): void {
    this.waitForTouch();
    this.touchNotice ??= this.toast.show({
      description: 'Toca la pantalla para oír los pagos en este equipo.',
      variant: 'info',
      duration: 0,
    });
  }

  /** La caja que solo tiene el turno abierto también suena: se le pide el toque. */
  private async askForTouchAtTheRegister(): Promise<void> {
    if (this.touchNotice || this.askingRegister) return;
    this.askingRegister = true;
    try {
      const response = await firstValueFrom(
        this.http
          .get<{ data: object | null }>(`${environment.apiUrl}/store/cash-registers/sessions/active`)
          .pipe(timeout(CLAIM_TIMEOUT_MS)),
      );
      if (response?.data && this.listens() && this.speech.needsUserGesture()) this.askForTouch();
    } catch {
      // Sin permiso de caja o sin red: no se sabe si tiene una abierta.
    } finally {
      this.askingRegister = false;
    }
  }

  private everything(): PaymentVoiceClaimRole[] {
    return this.preferences.current().announceAll ? ['announce_all'] : [];
  }

  /** Lo cobró o lo confirmó este equipo. */
  private chargedHere({ order_id, payment_ref }: PaymentVoiceSignal): boolean {
    return this.here.wasChargedHere(order_id) || this.here.wasChargedHere(payment_ref);
  }

  /** Una solicitud de pago que creó esta persona, en este equipo o en otro. */
  private requestedByMe({ payment_ref, created_by_user_id }: PaymentVoiceSignal): boolean {
    return (
      !!payment_ref?.startsWith('payment_request:') &&
      created_by_user_id !== null &&
      created_by_user_id === this.auth.userId()
    );
  }

  private enqueue(received: Received, roles: PaymentVoiceClaimRole[]): void {
    this.claims = this.claims.then(async () => {
      for (const role of roles) {
        if (!this.preferences.current().enabled || isOld(received)) return;
        const won = await this.claim(received.signal.event_id, role);
        if (!won?.play || !won.text) continue;
        void this.announce(won.text, won.tone ?? 'confirmed', received);
        return;
      }
    });
  }

  private async claim(eventId: string, as: PaymentVoiceClaimRole): Promise<PaymentVoiceClaimResult | null> {
    try {
      const response = await firstValueFrom(
        this.http
          .post<{ data: PaymentVoiceClaimResult }>(`${environment.apiUrl}/store/payment-voice/claim`, {
            event_id: eventId,
            device_id: this.here.deviceId(),
            as,
          })
          .pipe(timeout(CLAIM_TIMEOUT_MS)),
      );
      return response?.data ?? null;
    } catch {
      return null;
    }
  }

  private async announce(text: string, tone: PaymentVoiceTone, received: Received): Promise<void> {
    if (tone === 'review') this.toast.warning(text, undefined, 6_000);
    const outcome = await this.say(text, tone, () => isOld(received));
    // Sin voz en español (o bloqueada) quedan el tono y el texto.
    if (outcome !== 'spoken' && tone !== 'review') this.toast.info(text, undefined, 6_000);
  }

  private say(text: string, tone: PaymentVoiceTone, expired?: () => boolean): Promise<SpokenOutcome> {
    const { voiceURI, rate, volume } = this.preferences.current();
    return this.spoken.say('payments', {
      text,
      voiceURI,
      rate,
      volume,
      expired,
      before: () => this.tones.play(tone, volume),
    });
  }

  /** El primer toque en la página activa el sonido; no se vuelve a pedir. */
  private waitForTouch(): void {
    if (this.waitingForTouch) return;
    this.waitingForTouch = true;
    document.addEventListener(
      'click',
      () => {
        this.waitingForTouch = false;
        if (this.touchNotice) this.toast.dismiss(this.touchNotice);
        this.touchNotice = null;
        // También con el equipo en silencio: si luego se enciende, ya puede sonar.
        this.speech.unlock();
        this.tones.unlock();
        const held = this.held;
        this.held = [];
        held.forEach((received) => this.attendWhenKnown(received));
      },
      { capture: true, once: true },
    );
  }
}

const isOld = ({ at }: Received): boolean => Date.now() - at > MAX_AGE_MS;
