import { randomUUID } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { storeVoiceMode, type VoiceMode } from '../../settings/interfaces/store-settings.interface';
import { normalizeKitchenMode } from '../../kitchen-fire/kitchen-mode.util';
import { SubscriptionGateConfig } from '../../subscriptions/config/subscription-gate.config';
import { SubscriptionAccessService } from '../../subscriptions/services/subscription-access.service';
import {
  AgentQuotaService,
  type QuotaAgentKey,
} from '../../subscriptions/services/agent-quota.service';
import { isSynthesisLoss } from '../../vexi/vexi-speech.pipeline';
import { VexiSpeechService } from '../../vexi/vexi-speech.service';

/**
 * La voz del sistema es la de Vexi, el asistente del panel: su voz lee las
 * frases y su cupo mensual de lectura en voz es el que se descuenta.
 */
const KDS_VOICE_AGENT: QuotaAgentKey = 'vexi';

export interface KdsVoiceAudio {
  audioBase64: string;
  contentType: string;
}

/**
 * QUI-1272 — voz del tablero de cocina.
 *
 * No tiene motor, llave ni contador propio: sintetiza con `VexiSpeechService`
 * (modelo, voz y caché del sistema) y descuenta los segundos generados con
 * `AgentQuotaService`, igual que «Escuchar» de Vex. Las frases llevan nombres
 * de clientes, así que la caché va separada por tienda (`scope`).
 */
@Injectable()
export class KdsVoiceService {
  private readonly logger = new Logger(KdsVoiceService.name);

  /**
   * Frases generándose ahora mismo. Dos pantallas de la misma estación piden el
   * mismo aviso a la vez, antes de que la caché lo tenga: comparten la misma
   * generación en lugar de pagar dos.
   */
  private readonly inFlight = new Map<string, Promise<KdsVoiceAudio>>();

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly speech: VexiSpeechService,
    private readonly access: SubscriptionAccessService,
    private readonly agentQuota: AgentQuotaService,
    private readonly gateConfig: SubscriptionGateConfig,
  ) {}

  /**
   * El interruptor y la voz de la tienda del contexto; ningún otro ajuste. La
   * voz va aquí porque el tablero abierto no relee la configuración (QUI-1466).
   */
  async status(): Promise<{ enabled: boolean; mode: VoiceMode }> {
    const settings = await this.readSettings(this.requireStoreId());
    return { enabled: this.isOn(settings), mode: storeVoiceMode(settings) };
  }

  async speak(text: string): Promise<KdsVoiceAudio> {
    const storeId = this.requireStoreId();

    if (!this.isOn(await this.readSettings(storeId))) {
      throw new VendixHttpException(ErrorCodes.KDS_VOICE_DISABLED);
    }
    await this.assertPlan(storeId);

    const key = `${storeId}:${text}`;
    const running = this.inFlight.get(key);
    if (running) return running;

    const generation = this.generate(storeId, text).finally(() =>
      this.inFlight.delete(key),
    );
    this.inFlight.set(key, generation);
    return generation;
  }

  private requireStoreId(): number {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }

  private async readSettings(storeId: number): Promise<unknown> {
    const row = await this.prisma.store_settings.findFirst({
      where: { store_id: storeId },
      select: { settings: true },
    });
    return row?.settings;
  }

  /** Interruptor de la tienda. La cocina física no usa tablero: nunca habla. */
  private isOn(settings: unknown): boolean {
    const restaurant = (
      settings as {
        restaurant?: { kds_voice_enabled?: unknown; kitchen_mode?: unknown };
      } | null
    )?.restaurant;
    return (
      restaurant?.kds_voice_enabled === true &&
      normalizeKitchenMode(restaurant.kitchen_mode) !== 'physical'
    );
  }

  /**
   * Las dos compuertas de cualquier lectura en voz: suscripción + función
   * `realtime_voice` (lo que hace `AiAccessGuard`) y el cupo mensual de
   * segundos. Se evalúan aquí y no con el guard para responder con códigos del
   * KDS, que no abren el modal de planes sobre el tablero.
   */
  private async assertPlan(storeId: number): Promise<void> {
    const gate = await this.access.canUseAIFeature(storeId, 'realtime_voice');
    if (gate.mode === 'block' && this.gateConfig.isEnforce()) {
      // No se pudo consultar el plan: no es que el plan no la incluya.
      if (gate.reason === 'SUBSCRIPTION_INTERNAL_ERROR') {
        throw new VendixHttpException(ErrorCodes.KDS_VOICE_UNAVAILABLE);
      }
      throw new VendixHttpException(
        gate.reason === 'SUBSCRIPTION_006'
          ? ErrorCodes.KDS_VOICE_QUOTA_EXHAUSTED
          : ErrorCodes.KDS_VOICE_NOT_IN_PLAN,
      );
    }

    // `unavailable` deja pasar, como en las demás lecturas en voz.
    const { status } = await this.agentQuota.checkAgentVoice(
      storeId,
      KDS_VOICE_AGENT,
    );
    if (status === 'exhausted') {
      throw new VendixHttpException(ErrorCodes.KDS_VOICE_QUOTA_EXHAUSTED);
    }
    if (status === 'disabled') {
      throw new VendixHttpException(ErrorCodes.KDS_VOICE_NOT_IN_PLAN);
    }
  }

  private async generate(
    storeId: number,
    text: string,
  ): Promise<KdsVoiceAudio> {
    const params = await this.speech.resolveParams(KDS_VOICE_AGENT);
    const spoken = await this.speech.synthesize(text, {
      ...params,
      scope: `kds:${storeId}`,
    });

    if (!spoken || isSynthesisLoss(spoken)) {
      this.logger.warn(
        `KDS voice not generated (store ${storeId}): ${spoken ? spoken.reason : 'nothing speakable'}`,
      );
      throw new VendixHttpException(ErrorCodes.KDS_VOICE_UNAVAILABLE);
    }

    // Una frase servida desde la caché no generó audio: no descuenta cupo.
    if (spoken.generated) {
      await this.agentQuota.consumeAgentVoice(
        storeId,
        KDS_VOICE_AGENT,
        Math.round(spoken.seconds * 1000),
        `kds-voice-${randomUUID()}`,
      );
    }
    return {
      audioBase64: spoken.audioBase64,
      contentType: spoken.contentType,
    };
  }
}
