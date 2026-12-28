import { Injectable, inject } from '@angular/core';
import { Observable, firstValueFrom } from 'rxjs';
import { parseApiError } from '../utils/parse-api-error';
import { PanelVoicePreferencesService } from './panel-voice-preferences.service';
import { VoiceMoveNoticeService } from './voice-move-notice.service';
import { VexiVoicePipelineService } from './vexi-voice-pipeline.service';
import { autoFallbackNotice } from './voice-readout.types';

export interface PanelSpeechSegment {
  index: number;
  audio_base64: string;
  content_type?: string;
}

export interface PanelSpeechSynthesisResult {
  segments: PanelSpeechSegment[];
  complete: boolean;
}

export interface PanelMessageReadoutOptions {
  /** Prefijo único de turno en el pipeline compartido (ej. `listen-`, `vex-design-msg:`). */
  turnPrefix: string;
  messageId: string;
  text: string;
  /** Devuelve `false` si la persona detuvo o empezó otro audio mientras llegaba el servidor. */
  isCurrent: () => boolean;
  /** Segmentos ya cacheados para este mensaje (evita llamar al servidor de nuevo). */
  cachedSegments?: readonly PanelSpeechSegment[] | null;
  /** Llama al endpoint de síntesis Vendix del módulo (solo se invoca fuera de modo `device`). */
  synthesize: () => Observable<PanelSpeechSynthesisResult>;
  /** Registra el `turnId` activo del mensaje antes de iniciar la reproducción. */
  onStartTurn: (turnId: string) => void;
  onLoadingChange?: (loading: boolean) => void;
  onCacheSegments?: (segments: PanelSpeechSegment[]) => void;
  onNotice?: (message: string, level: 'info' | 'warning') => void;
  onError?: (error: unknown) => void;
}

const VOICE_FALLBACK_REASON_CODES = new Set([
  'voice_quota_exhausted',
  'voice_not_in_plan',
]);

/**
 * Extrae el motivo humano del error cuando la síntesis Vendix se rechaza por
 * cupo agotado o por no estar incluida en el plan; para otros fallos devuelve
 * `null` para usar el aviso genérico de respaldo.
 */
export function extractVoiceFallbackReason(error: unknown): string | null {
  const err = error as
    | {
        error?: { error_code?: string; code?: string; message?: string };
        error_code?: string;
        code?: string;
      }
    | null
    | undefined;
  const parsed = parseApiError(error);
  const code =
    err?.error?.error_code ??
    err?.error?.code ??
    err?.error_code ??
    err?.code ??
    parsed.errorCode ??
    '';
  if (!VOICE_FALLBACK_REASON_CODES.has(code)) return null;
  const rawMessage =
    (typeof err?.error?.message === 'string' && err.error.message.trim()) ||
    parsed.userMessage?.trim() ||
    '';
  return rawMessage || null;
}

/**
 * QUI-1298 — servicio único de «leer mensaje en voz alta» para Vex, el editor
 * de diseño y cualquier módulo futuro del panel que hable.
 *
 * Respeta siempre `PanelVoicePreferencesService`:
 * - `device`: lee localmente con la voz del equipo sin llamar al servidor ni gastar minutos.
 * - `vendix`: usa la síntesis del servidor (o caché) y reporta errores al módulo.
 * - `auto`: intenta voz Vendix y, si falla o el cupo se agotó, pasa a la voz del equipo
 *   avisando una sola vez por cambio de fuente con el motivo específico cuando existe.
 */
@Injectable({ providedIn: 'root' })
export class PanelMessageReadoutService {
  private readonly panelVoice = inject(PanelVoicePreferencesService);
  private readonly pipeline = inject(VexiVoicePipelineService);
  private readonly moveNotice = inject(VoiceMoveNoticeService);

  async readMessage(options: PanelMessageReadoutOptions): Promise<void> {
    const text = options.text.trim();
    if (!text) return;

    this.pipeline.primeAudio?.();
    const voiceMode = this.panelVoice.mode();

    if (voiceMode === 'device') {
      void this.moveNotice.tellOnce();
      const turnId = `${options.turnPrefix}device:${options.messageId}:${Date.now()}`;
      options.onStartTurn(turnId);
      void this.pipeline.speakWithDevice?.(
        turnId,
        text,
        this.panelVoice.snapshot(),
      );
      return;
    }

    if (options.cachedSegments?.length) {
      this.panelVoice.resetActiveSource();
      this.playSegments(
        `${options.turnPrefix}${options.messageId}:${Date.now()}`,
        options.cachedSegments,
        options.onStartTurn,
      );
      return;
    }

    options.onLoadingChange?.(true);
    try {
      const { segments, complete } = await firstValueFrom(options.synthesize());
      if (!options.isCurrent()) return;

      if (!segments.length) {
        if (voiceMode === 'auto') {
          this.fallbackToDevice(options, text, null);
          return;
        }
        options.onNotice?.(
          complete
            ? 'Este mensaje no tiene texto para reproducir en voz alta.'
            : 'No se pudo generar el audio de este mensaje. Intenta de nuevo.',
          'warning',
        );
        return;
      }

      if (complete) {
        options.onCacheSegments?.(segments);
      } else {
        options.onNotice?.(
          'Parte del audio no se pudo generar. Vuelve a tocar «Escuchar» para oírlo completo.',
          'warning',
        );
      }

      this.panelVoice.resetActiveSource();
      this.playSegments(
        `${options.turnPrefix}${options.messageId}:${Date.now()}`,
        segments,
        options.onStartTurn,
      );
    } catch (error) {
      if (!options.isCurrent()) return;
      if (voiceMode === 'auto') {
        this.fallbackToDevice(options, text, extractVoiceFallbackReason(error));
        return;
      }
      options.onError?.(error);
    } finally {
      if (options.isCurrent()) {
        options.onLoadingChange?.(false);
      }
    }
  }

  private playSegments(
    turnId: string,
    segments: readonly PanelSpeechSegment[],
    onStartTurn: (turnId: string) => void,
  ): void {
    onStartTurn(turnId);
    this.pipeline.startTurn(turnId);
    [...segments]
      .sort((a, b) => a.index - b.index)
      .forEach((segment, idx) => {
        this.pipeline.enqueue(turnId, {
          index: idx,
          audio_base64: segment.audio_base64,
          content_type: segment.content_type || 'audio/mpeg',
        });
      });
    this.pipeline.finishTurn(turnId);
  }

  private fallbackToDevice(
    options: PanelMessageReadoutOptions,
    text: string,
    reason: string | null,
  ): void {
    const notice = autoFallbackNotice(reason);
    if (this.panelVoice.markFallbackToDevice(notice)) {
      options.onNotice?.(notice, 'info');
    }
    const turnId = `${options.turnPrefix}auto-device:${options.messageId}:${Date.now()}`;
    options.onStartTurn(turnId);
    void this.pipeline.speakWithDevice?.(
      turnId,
      text,
      this.panelVoice.snapshot(),
    );
  }
}
