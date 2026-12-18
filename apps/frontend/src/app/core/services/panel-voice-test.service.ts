import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../environments/environment';
import { BrowserSpeechService } from './browser-speech.service';
import { PanelVoicePreferencesService } from './panel-voice-preferences.service';
import { VexiVoicePipelineService } from './vexi-voice-pipeline.service';
import {
  NO_SPANISH_VOICE_MESSAGE,
  UNSUPPORTED_BROWSER_SPEECH_MESSAGE,
} from './voice-readout.types';

const TEST_PHRASE = 'Así suena la lectura en voz en este equipo.';

interface VexSpeechResponse {
  data?: {
    segments?: Array<{
      index: number;
      audio_base64: string;
      content_type: string;
    }>;
  };
}

/**
 * QUI-1298 — prueba rápida de voz para el selector compartido de Vex y Vexi en
 * el panel (sin duplicar la lógica entre Configuración, Vex y Vexi).
 */
@Injectable({ providedIn: 'root' })
export class PanelVoiceTestService {
  private readonly http = inject(HttpClient, { optional: true });
  private readonly prefs = inject(PanelVoicePreferencesService);
  private readonly browserSpeech = inject(BrowserSpeechService);
  private readonly pipeline = inject(VexiVoicePipelineService, { optional: true });

  readonly testing = signal(false);
  readonly notice = signal<string | null>(null);

  async test(): Promise<void> {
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

      const ok = await this.testVendix();
      if (ok) {
        this.prefs.resetActiveSource();
        return;
      }

      if (mode === 'auto') {
        const msg =
          'No se pudo usar la voz Vendix; probando con la voz de este equipo.';
        this.prefs.markFallbackToDevice(msg);
        this.notice.set(msg);
        await this.testDevice(false);
      } else {
        this.notice.set(
          'No se pudo reproducir la voz Vendix en este momento. Puedes probar la voz de este equipo.',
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
      this.notice.set('No se pudo reproducir la voz de este equipo.');
    }
  }

  private async testVendix(): Promise<boolean> {
    if (!this.http || !this.pipeline) return false;
    try {
      const res = await firstValueFrom(
        this.http.post<VexSpeechResponse>(
          `${environment.apiUrl}/store/vex/speech`,
          { text: TEST_PHRASE },
        ),
      );
      const segments = res?.data?.segments ?? [];
      if (!segments.length) return false;
      const turnId = `panel-voice-test-${Date.now()}`;
      this.pipeline.startTurn(turnId);
      for (const seg of segments) {
        this.pipeline.enqueue(turnId, seg);
      }
      this.pipeline.finishTurn(turnId);
      return true;
    } catch {
      return false;
    }
  }
}
