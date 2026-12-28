import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../environments/environment';
import { parseApiError } from '../utils/parse-api-error';
import { BrowserSpeechService } from './browser-speech.service';
import { PanelVoicePreferencesService } from './panel-voice-preferences.service';
import { VexiVoicePipelineService } from './vexi-voice-pipeline.service';
import {
  NO_SPANISH_VOICE_MESSAGE,
  UNSUPPORTED_BROWSER_SPEECH_MESSAGE,
  autoFallbackNotice,
} from './voice-readout.types';

const TEST_PHRASE = 'Así suena la lectura en voz en este equipo.';

export type PanelVoiceTestAgent = 'vex' | 'vexi';

interface PanelSpeechResponse {
  data?: {
    segments?: Array<{
      index: number;
      audio_base64: string;
      content_type: string;
    }>;
  };
}

type VendixTestOutcome =
  | { ok: true }
  | {
      ok: false;
      kind: 'permission' | 'quota_or_plan' | 'unavailable';
      message?: string;
    };

/**
 * QUI-1298 — prueba rápida de voz para el selector compartido de Vex y Vexi en
 * el panel (sin duplicar la lógica entre Configuración, Vex, editor y Vexi).
 */
@Injectable({ providedIn: 'root' })
export class PanelVoiceTestService {
  private readonly http = inject(HttpClient, { optional: true });
  private readonly prefs = inject(PanelVoicePreferencesService);
  private readonly browserSpeech = inject(BrowserSpeechService);
  private readonly pipeline = inject(VexiVoicePipelineService, {
    optional: true,
  });

  readonly testing = signal(false);
  readonly notice = signal<string | null>(null);

  async test(agent: PanelVoiceTestAgent = 'vexi'): Promise<void> {
    if (this.testing()) return;
    this.testing.set(true);
    this.notice.set(null);
    this.pipeline?.primeAudio();
    this.browserSpeech.unlock();

    try {
      const mode = this.prefs.mode();
      if (mode === 'device') {
        await this.testDevice();
        return;
      }

      const outcome = await this.testVendix(agent);
      if (outcome.ok) {
        this.prefs.resetActiveSource();
        return;
      }

      // QUI-1298 (M3): un 401/403 de permisos o agente apagado nunca debe
      // marcar respaldo ni mentir que ahora se usa «Voz del dispositivo».
      if (outcome.kind === 'permission') {
        this.notice.set(
          outcome.message ||
            'No tienes permiso para probar la Voz de Vendix desde aquí.',
        );
        return;
      }

      if (mode === 'auto') {
        const msg =
          outcome.kind === 'quota_or_plan'
            ? autoFallbackNotice(outcome.message)
            : 'No se pudo usar la Voz de Vendix; probando con la voz del dispositivo.';
        this.prefs.markFallbackToDevice(msg);
        this.notice.set(msg);
        await this.testDevice(false);
      } else {
        this.notice.set(
          outcome.kind === 'quota_or_plan' && outcome.message
            ? outcome.message
            : 'No se pudo reproducir la Voz de Vendix en este momento. Puedes probar la voz del dispositivo.',
        );
      }
    } finally {
      this.testing.set(false);
    }
  }

  private async testDevice(clearNoticeOnOk = true): Promise<void> {
    const result = await this.browserSpeech.speak(TEST_PHRASE, {
      voiceURI: this.prefs.voiceURI(),
      rate: this.prefs.rate(),
      volume: this.prefs.volume() / 100,
    });
    if (result.ok) {
      if (clearNoticeOnOk) this.notice.set(null);
      return;
    }
    if (result.reason === 'no_spanish_voice') {
      this.notice.set(NO_SPANISH_VOICE_MESSAGE);
    } else if (result.reason === 'unsupported') {
      this.notice.set(UNSUPPORTED_BROWSER_SPEECH_MESSAGE);
    } else if (result.reason !== 'cancelled') {
      this.notice.set('No se pudo reproducir la voz del dispositivo.');
    }
  }

  private async testVendix(
    agent: PanelVoiceTestAgent,
  ): Promise<VendixTestOutcome> {
    if (!this.http || !this.pipeline) {
      return { ok: false, kind: 'unavailable' };
    }
    const endpoint =
      agent === 'vex'
        ? `${environment.apiUrl}/store/vex/speech`
        : `${environment.apiUrl}/store/ai-chat/speech`;
    try {
      const res = await firstValueFrom(
        this.http.post<PanelSpeechResponse>(endpoint, { text: TEST_PHRASE }),
      );
      const segments = res?.data?.segments ?? [];
      if (!segments.length) return { ok: false, kind: 'unavailable' };
      const turnId = `panel-voice-test-${Date.now()}`;
      this.pipeline.startTurn(turnId);
      for (const seg of segments) {
        this.pipeline.enqueue(turnId, seg);
      }
      this.pipeline.finishTurn(turnId);
      return { ok: true };
    } catch (error) {
      return this.classifyError(error);
    }
  }

  private classifyError(error: unknown): Exclude<VendixTestOutcome, { ok: true }> {
    const status =
      error instanceof HttpErrorResponse
        ? error.status
        : (error as { status?: number } | null | undefined)?.status;
    const body =
      error instanceof HttpErrorResponse
        ? (error.error as { error_code?: string; code?: string; message?: string } | null)
        : (error as { error?: { error_code?: string; code?: string; message?: string } } | null | undefined)?.error;
    const parsed = parseApiError(error);
    const code = body?.error_code ?? body?.code ?? parsed.errorCode ?? '';
    const message =
      (typeof body?.message === 'string' && body.message.trim()) ||
      parsed.userMessage?.trim() ||
      undefined;

    if (code === 'voice_quota_exhausted' || code === 'voice_not_in_plan') {
      return { ok: false, kind: 'quota_or_plan', message };
    }
    if (status === 401 || status === 403) {
      return { ok: false, kind: 'permission', message };
    }
    if (status === 429) {
      return { ok: false, kind: 'quota_or_plan', message };
    }
    return { ok: false, kind: 'unavailable', message };
  }
}
