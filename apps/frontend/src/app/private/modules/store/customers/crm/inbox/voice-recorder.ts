import { Injectable, InjectionToken, OnDestroy, computed, inject, signal } from '@angular/core';
import type Recorder from 'opus-recorder';

/** Copied by angular.json from `opus-recorder`; it encodes outside the main thread. */
const ENCODER_PATH = '/opus/encoderWorker.min.js';
/**
 * Clear for speech, and almost 4 minutes fit in the 512 KB up to which WhatsApp
 * shows the play button right away (a heavier note is downloaded first).
 */
const BIT_RATE = 16_000;
const VOICE_APPLICATION = 2048;
const FINISH_TIMEOUT_MS = 5_000;

export const VOICE_NOTE_MIN_SECONDS = 1;
export const VOICE_NOTE_MAX_SECONDS = 5 * 60;

/** Loaded the first time somebody records. */
export const OPUS_RECORDER_LOADER = new InjectionToken<() => Promise<typeof Recorder>>(
  'OPUS_RECORDER_LOADER',
  { providedIn: 'root', factory: () => () => import('opus-recorder').then((module) => module.default) },
);

/**
 * `starting`: waiting for the permission. `preparing`: already granted, the
 * recorder is loading. `stopped`: nothing else is recorded, but the note can
 * still be sent.
 */
export type VoiceRecorderState = 'idle' | 'starting' | 'preparing' | 'recording' | 'stopped';

interface Capture {
  context: AudioContext;
  stream: MediaStream | null;
  recorder: Recorder | null;
  timer: ReturnType<typeof setInterval> | null;
  /** Set when the capture stops; the encoder delivers the whole file once. */
  file: Promise<Uint8Array<ArrayBuffer>> | null;
}

/**
 * QUI-1524 · Records a voice note as mono Ogg/Opus, the only format WhatsApp
 * shows as one. Browsers record WebM or MP4 on their own, so it is encoded
 * here. Everything stays in memory: a cancelled note leaves nothing behind.
 */
@Injectable()
export class VoiceRecorder implements OnDestroy {
  private readonly loadRecorder = inject(OPUS_RECORDER_LOADER);
  private capture: Capture | null = null;

  private readonly _state = signal<VoiceRecorderState>('idle');
  private readonly _seconds = signal(0);
  readonly state = this._state.asReadonly();
  readonly seconds = this._seconds.asReadonly();
  readonly active = computed(() => this._state() !== 'idle');
  readonly longEnough = computed(() => this._seconds() >= VOICE_NOTE_MIN_SECONDS);

  /** Asks for the microphone and records. Returns why it could not, or null. */
  async start(): Promise<string | null> {
    if (this.capture) return null;
    if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === 'undefined') {
      return 'Este navegador no permite grabar audio. Actualízalo o usa otro.';
    }
    // Created inside the click: Safari keeps it silent otherwise.
    const capture: Capture = {
      context: new AudioContext(),
      stream: null,
      recorder: null,
      timer: null,
      file: null,
    };
    this.capture = capture;
    this._seconds.set(0);
    this._state.set('starting');
    try {
      capture.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      // Cancelled while the browser was asking for the permission.
      if (this.capture !== capture) return this.discard(capture);
      this._state.set('preparing');
      const OpusRecorder = await this.loadRecorder();
      if (this.capture !== capture) return this.discard(capture);
      const recorder = new OpusRecorder({
        encoderPath: ENCODER_PATH,
        encoderApplication: VOICE_APPLICATION,
        encoderBitRate: BIT_RATE,
        numberOfChannels: 1,
        sourceNode: capture.context.createMediaStreamSource(capture.stream),
      });
      capture.recorder = recorder;
      await recorder.start();
      if (this.capture !== capture) return this.discard(capture);

      const startedAt = capture.context.currentTime;
      // The audio clock: it stops when the phone suspends the recording.
      capture.timer = setInterval(() => {
        const seconds = Math.min(capture.context.currentTime - startedAt, VOICE_NOTE_MAX_SECONDS);
        this._seconds.set(seconds);
        if (seconds >= VOICE_NOTE_MAX_SECONDS) this.stop(capture);
      }, 200);
      // Microphone unplugged or taken by a call: what was recorded stays.
      capture.stream.getAudioTracks()[0]?.addEventListener('ended', () => this.stop(capture));
      this._state.set('recording');
      return null;
    } catch (error) {
      this.discard(capture);
      // Cancelled: nobody is waiting for this answer.
      if (this.capture !== capture) return null;
      this.reset();
      return microphoneProblem(error);
    }
  }

  /** Ends the note and hands its file; null when it could not be saved. */
  async finish(): Promise<File | null> {
    const capture = this.capture;
    if (!capture || !this.longEnough()) return null;
    this.stop(capture);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const bytes = await Promise.race([
      capture.file,
      new Promise<null>((resolve) => {
        timeout = setTimeout(() => resolve(null), FINISH_TIMEOUT_MS);
      }),
    ]).catch(() => null);
    clearTimeout(timeout);
    if (this.capture !== capture) return null;
    this.discard(capture);
    this.reset();
    return bytes?.length ? new File([bytes], 'nota-de-voz.ogg', { type: 'audio/ogg' }) : null;
  }

  /** Throws the note away and turns the microphone off. */
  cancel(): void {
    const capture = this.capture;
    if (!capture) return;
    this.reset();
    this.discard(capture);
  }

  ngOnDestroy(): void {
    this.cancel();
  }

  private stop(capture: Capture): void {
    if (capture.file || !capture.recorder) return;
    const { recorder } = capture;
    if (capture.timer) clearInterval(capture.timer);
    capture.file = new Promise((resolve, reject) => {
      recorder.ondataavailable = resolve;
      recorder.stop().catch(reject);
    });
    // Handled by `finish`; a cancelled note does not wait for it.
    capture.file.catch(() => undefined);
    stopMicrophone(capture);
    if (this.capture === capture) this._state.set('stopped');
  }

  private reset(): void {
    this.capture = null;
    this._seconds.set(0);
    this._state.set('idle');
  }

  private discard(capture: Capture): null {
    if (capture.timer) clearInterval(capture.timer);
    stopMicrophone(capture);
    void capture.recorder?.close().catch(() => undefined);
    if (capture.context.state !== 'closed') void capture.context.close().catch(() => undefined);
    return null;
  }
}

function stopMicrophone(capture: Capture): void {
  capture.stream?.getTracks().forEach((track) => track.stop());
}

function microphoneProblem(error: unknown): string {
  switch ((error as { name?: string } | null)?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'El navegador no tiene permiso para usar el micrófono. Actívalo en el candado de la barra de direcciones y vuelve a intentarlo.';
    case 'NotFoundError':
      return 'No encontramos un micrófono. Conecta uno y vuelve a intentarlo.';
    case 'NotReadableError':
      return 'Otra aplicación está usando el micrófono. Ciérrala y vuelve a intentarlo.';
    default:
      return 'No se pudo empezar a grabar. Vuelve a intentarlo.';
  }
}
