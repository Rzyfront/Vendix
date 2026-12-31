import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { BrowserSpeechService } from '../../../../../core/services/browser-speech.service';
import {
  type LiveMicrophone,
  LiveMicrophoneService,
} from '../../../../../core/services/live-microphone.service';
import { PanelVoicePreferencesService } from '../../../../../core/services/panel-voice-preferences.service';
import {
  VexiVoicePipelineService,
  micIssueFrom,
  micLevelFromFloat,
  transcriptionIssueFrom,
} from '../../../../../core/services/vexi-voice-pipeline.service';
import { VexiVoiceSafetyService } from '../../../../../core/services/vexi-voice-safety.service';
import {
  VoiceActivityDetector,
  encodeVoiceWav,
} from '../../../../../core/services/voice-activity-detector';
import { VoiceCueService } from '../../../../../core/services/voice-cue.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { VEX_COPY } from '../vex-copy';
import { VexChatStore } from './vex-chat.store';
import { isUsableTranscript, soundsLikeEcho } from './vex-live.util';

export type VexLivePhase =
  | 'off'
  /** Abriendo el micrófono y conociendo el ruido del lugar. */
  | 'opening'
  /** Micrófono abierto; nadie habla. */
  | 'listening'
  /** La persona está hablando. */
  | 'hearing';

/** Sin voz durante este rato, la conversación se cierra sola. */
export const LIVE_IDLE_MS = 120_000;
/** El altavoz y la sala siguen sonando un momento después de que Vex termina. */
const SPEAKER_TAIL_MS = 400;
/** Mensajes vacíos seguidos con los que ya vale la pena avisar del ruido. */
const NOISY_AFTER = 3;
/** El plan o la cuota de IA no lo permiten: seguir intentando no sirve. */
const REFUSED = [401, 402, 403, 410, 429];

type ClipResult = { text: string } | { error: unknown };

/** Un mensaje hablado: sus pedazos se pasan a texto mientras la persona sigue. */
interface Phrase {
  over_speaker: boolean;
  conversation_id: number | null;
  clips: Promise<ClipResult>[];
}

export interface VexLiveNotice {
  text: string;
  /** Se queda hasta que la persona lo cierre: pudo no estar mirando. */
  sticky: boolean;
}

/**
 * QUI-1540 · Conversar con Vex sin presionar nada. Une lo que ya existe: oye el
 * micrófono, el detector dice cuándo empieza y termina la persona, el dictado
 * de siempre lo pasa a texto y el mensaje entra al chat como uno escrito. Por
 * eso hablar en vivo no aprueba cambios: las tarjetas siguen igual.
 *
 * Lo provee la página de Vex, junto a `VexChatStore`.
 */
@Injectable()
export class VexLiveStore {
  private readonly chat = inject(VexChatStore);
  private readonly pipeline = inject(VexiVoicePipelineService);
  private readonly speech = inject(BrowserSpeechService);
  private readonly microphone = inject(LiveMicrophoneService);
  private readonly prefs = inject(PanelVoicePreferencesService);
  private readonly safety = inject(VexiVoiceSafetyService);
  private readonly cues = inject(VoiceCueService);
  private readonly toast = inject(ToastService);
  private readonly copy = VEX_COPY.live;

  private readonly _phase = signal<VexLivePhase>('off');
  private readonly _muted = signal(false);
  private readonly _level = signal<number | null>(null);
  private readonly _transcribing = signal(0);
  private readonly _sent = signal(0);
  private readonly _notice = signal<VexLiveNotice | null>(null);
  private readonly _unsent = signal<string | null>(null);

  readonly phase = this._phase.asReadonly();
  readonly active = computed(() => this._phase() !== 'off');
  readonly muted = this._muted.asReadonly();
  /** Una aprobación hablada usa el micrófono: lo que se diga es solo para ella. */
  readonly paused = computed(() => this.active() && this.safety.consentInCourse());
  /** Volumen del micrófono (0 a 1); `null` si no se está oyendo. */
  readonly level = this._level.asReadonly();
  readonly transcribing = computed(() => this._transcribing() > 0);
  /** Cuántos mensajes hablados se han enviado. */
  readonly sent = this._sent.asReadonly();
  readonly notice = this._notice.asReadonly();
  /** Lo que se dijo y no se pudo enviar: queda escrito para la persona. */
  readonly unsent = this._unsent.asReadonly();

  private readonly detector = new VoiceActivityDetector({
    started: (over_speaker) => this.onStarted(over_speaker),
    clip: (samples) => this.onClip(samples),
    ended: (accepted) => this.onEnded(accepted),
  });
  /** Cambia en cada encendido y apagado: lo que llegue tarde se descarta. */
  private run = 0;
  private mic: LiveMicrophone | null = null;
  private phrase: Phrase | null = null;
  private queue: Promise<void> = Promise.resolve();
  private outbox: string[] = [];
  private outbox_conversation: number | null = null;
  private ensuring: Promise<number | null> | null = null;
  private voice_was_on = false;
  private last_activity = 0;
  private last_level = 0;
  private speaker_until = 0;
  private failures = 0;
  private empties = 0;
  private clock: ReturnType<typeof setInterval> | null = null;
  private wake_lock: { release(): Promise<void> } | null = null;

  constructor() {
    const hidden = () => {
      if (document.visibilityState === 'hidden' && this.active())
        this.end(this.copy.closed_hidden, true);
    };
    document.addEventListener('visibilitychange', hidden);
    inject(DestroyRef).onDestroy(() => {
      document.removeEventListener('visibilitychange', hidden);
      if (!this.active()) return;
      this.close();
      this.toast.info(this.copy.closed_left);
    });
  }

  /** Llamar dentro del toque: abre el micrófono y deja lista la voz de Vex. */
  async start(): Promise<void> {
    if (this.active()) return;
    if (!this.microphone.supported())
      return this.say(VEX_COPY.composer.voice_issue.unsupported);
    const run = ++this.run;
    this._phase.set('opening');
    this._notice.set(null);
    this._unsent.set(null);
    this.last_activity = Date.now();
    this.failures = 0;
    this.empties = 0;
    this.cues.unlock();
    this.pipeline.cancelTurn();
    this.voice_was_on = this.chat.voice_mode();
    if (this.voice_was_on) this.pipeline.primeAudio();
    else this.chat.toggleVoiceMode();
    try {
      const mic = await this.microphone.open({
        audio: (samples) => {
          if (run === this.run) this.onAudio(samples);
        },
        lost: () => {
          if (run === this.run) this.end(this.copy.closed_mic_lost, true);
        },
      });
      if (run !== this.run) return mic.close();
      this.mic = mic;
    } catch (error) {
      if (run === this.run)
        this.end(VEX_COPY.composer.voice_issue[micIssueFrom(error)], true);
      return;
    }
    this.clock = setInterval(() => this.checkIdle(), 1000);
    void this.keepScreenOn(run);
  }

  /** Un toque para terminar. Vex también se calla. */
  stop(): void {
    if (!this.active()) return;
    const pending = this._phase() === 'hearing' || this.transcribing() || this.outbox.length > 0;
    this.end(pending ? this.copy.closed_unsent : this.copy.closed, false);
  }

  toggleMute(): void {
    if (!this.mic) return;
    const muted = !this._muted();
    this._muted.set(muted);
    this.mic.setEnabled(!muted);
    this.last_activity = Date.now();
    this.dropPhrase();
  }

  /** El aviso ya se mostró. */
  clearNotice(): void {
    this._notice.set(null);
  }

  /** Lo no enviado ya quedó escrito en la caja. */
  clearUnsent(): void {
    this._unsent.set(null);
  }

  // --- lo que oye ------------------------------------------------------------

  private onAudio(samples: Float32Array): void {
    if (this._muted() || this.paused()) {
      if (this.phrase) this.dropPhrase();
      this._level.set(0);
      return;
    }
    const now = Date.now();
    if (this.pipeline.speaking() || this.speech.speaking()) this.speaker_until = now + SPEAKER_TAIL_MS;
    const speaker = now < this.speaker_until;
    this.detector.sensitivity = this.prefs.sensitivity();
    this.detector.push(samples, speaker);
    // La respuesta empezó a sonar mientras la persona ya hablaba.
    if (this.detector.speaking && this.pipeline.speaking()) this.chat.stopAudio();
    if (this._phase() === 'opening' && (speaker || this.detector.ready)) {
      this._phase.set('listening');
      this.cue('start');
    }
    if (now - this.last_level < 66) return;
    this.last_level = now;
    this._level.set(micLevelFromFloat(samples));
  }

  private onStarted(over_speaker: boolean): void {
    this.phrase = { over_speaker, conversation_id: this.chat.activeNumericId(), clips: [] };
    this._phase.set('hearing');
    if (this.pipeline.speaking()) this.chat.stopAudio();
  }

  /** Cada pedazo se pasa a texto apenas hay una pausa, sin esperar el final. */
  private onClip(samples: Float32Array): void {
    const phrase = this.phrase;
    if (!phrase) return;
    phrase.clips.push(
      this.transcribe(phrase, samples).then(
        (text): ClipResult => ({ text }),
        (error: unknown): ClipResult => ({ error }),
      ),
    );
  }

  private async transcribe(phrase: Phrase, samples: Float32Array): Promise<string> {
    if (phrase.conversation_id === null) {
      this.ensuring ??= this.chat
        .ensureVoiceConversation()
        .finally(() => (this.ensuring = null));
      phrase.conversation_id = await this.ensuring;
      if (phrase.conversation_id === null) throw new Error(VEX_COPY.composer.voice_no_chat);
    }
    return this.pipeline.transcribeClip(encodeVoiceWav(samples), {
      conversation_id: phrase.conversation_id,
      agent_key: 'vex',
    });
  }

  private onEnded(accepted: boolean): void {
    const phrase = this.phrase;
    this.phrase = null;
    this._phase.set('listening');
    if (accepted) this.cue('end');
    if (!phrase?.clips.length) return this.flush();
    const run = this.run;
    this._transcribing.update((count) => count + 1);
    // En fila: dos mensajes seguidos llegan en el orden en que se dijeron.
    this.queue = this.queue.then(() => this.settle(phrase, run));
  }

  private dropPhrase(): void {
    this.phrase = null;
    this.detector.drop();
    if (this._phase() === 'hearing') this._phase.set('listening');
    this.flush();
  }

  // --- lo que envía ----------------------------------------------------------

  private async settle(phrase: Phrase, run: number): Promise<void> {
    const results = await Promise.all(phrase.clips);
    if (run !== this.run) return;
    this._transcribing.update((count) => count - 1);
    const failed = results.find((result): result is { error: unknown } => 'error' in result);
    if (failed) {
      this.onFailure(failed.error);
      if (run === this.run) this.flush();
      return;
    }
    this.failures = 0;
    const text = results
      .map((result) => ('text' in result ? result.text.trim() : ''))
      .filter(Boolean)
      .join(' ');
    const usable =
      isUsableTranscript(text) && !(phrase.over_speaker && soundsLikeEcho(text, this.lastAnswer()));
    this.detector.feedback(usable);
    if (usable) {
      this.empties = 0;
      this.outbox.push(text);
      this.outbox_conversation = phrase.conversation_id;
    } else if (++this.empties === NOISY_AFTER) this.say(this.copy.noisy);
    this.flush();
  }

  /** Envía lo dicho. Si la persona ya siguió hablando, espera y va todo junto. */
  private flush(): void {
    if (!this.outbox.length || this.detector.speaking || this.transcribing()) return;
    const text = this.outbox.join(' ');
    this.outbox = [];
    this.last_activity = Date.now();
    if (this.chat.activeNumericId() !== this.outbox_conversation) {
      this._unsent.set(text);
      return this.say(this.copy.left_written);
    }
    // Respondía a lo anterior: se detiene y atiende lo nuevo.
    if (this.chat.is_agent_typing() && !this.chat.is_resuming()) this.chat.stopStream();
    this._sent.update((count) => count + 1);
    this.chat.sendMessage(text);
  }

  private onFailure(error: unknown): void {
    const { status, error: body } = (error ?? {}) as {
      status?: number;
      error?: { message?: unknown };
    };
    const issue = transcriptionIssueFrom(error);
    const server = body?.message;
    const text =
      status === undefined && error instanceof Error
        ? error.message
        : issue === 'transcription' && typeof server === 'string'
          ? server
          : VEX_COPY.composer.voice_issue[issue];
    if (REFUSED.includes(status ?? 0) || ++this.failures >= 2) this.end(text, true);
    else this.say(text);
  }

  private lastAnswer(): string {
    const messages = this.chat.active_conversation()?.messages ?? [];
    for (let i = messages.length - 1; i >= 0; i--)
      if (messages[i].role === 'agent' && messages[i].content) return messages[i].content;
    return '';
  }

  // --- encendido y apagado ---------------------------------------------------

  private checkIdle(): void {
    const busy =
      this.detector.speaking ||
      this.transcribing() ||
      this.chat.is_agent_typing() ||
      this.pipeline.speaking();
    // Un ruido que parecía voz no cuenta como actividad; esperar a Vex, sí.
    if (busy && !this.detector.speaking) this.last_activity = Date.now();
    if (!busy && Date.now() - this.last_activity >= LIVE_IDLE_MS)
      this.end(this.copy.closed_idle, true);
  }

  private end(text: string, sticky: boolean): void {
    this.close();
    if (!this.voice_was_on && this.chat.voice_mode()) this.chat.toggleVoiceMode();
    else this.chat.stopAudio();
    this.cues.play('end');
    this.say(text, sticky);
  }

  /** Suelta el micrófono y la pantalla. No toca la voz de Vex. */
  private close(): void {
    this.run++;
    this.mic?.close();
    this.mic = null;
    if (this.clock) clearInterval(this.clock);
    this.clock = null;
    void this.wake_lock?.release().catch(() => undefined);
    this.wake_lock = null;
    this.detector.reset();
    this.phrase = null;
    this.outbox = [];
    this.queue = Promise.resolve();
    this.speaker_until = 0;
    this._transcribing.set(0);
    this._level.set(null);
    this._muted.set(false);
    this._phase.set('off');
  }

  /** Sin tocar el celular la pantalla se bloquearía y cortaría la conversación. */
  private async keepScreenOn(run: number): Promise<void> {
    try {
      const lock = await navigator.wakeLock?.request('screen');
      if (!lock) return;
      if (run === this.run) this.wake_lock = lock;
      else await lock.release();
    } catch {
      // Batería baja o navegador sin esta función: la conversación sigue igual.
    }
  }

  /** El aviso suena por el altavoz: no es la persona. */
  private cue(kind: 'start' | 'end'): void {
    this.cues.play(kind);
    this.speaker_until = Math.max(this.speaker_until, Date.now() + SPEAKER_TAIL_MS);
  }

  private say(text: string, sticky = false): void {
    this._notice.set({ text, sticky });
  }
}
