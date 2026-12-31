import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom, throwError, type MonoTypeOperatorFunction } from 'rxjs';
import { map, timeout } from 'rxjs/operators';
import { VexiVoiceSafetyService } from './vexi-voice-safety.service';
import { BrowserSpeechService, type BrowserSpeakResult } from './browser-speech.service';
import { SpokenQueueService } from './spoken-queue.service';
import {
  NO_SPANISH_VOICE_MESSAGE,
  UNSUPPORTED_BROWSER_SPEECH_MESSAGE,
  stripMarkdownForBrowserSpeech,
  type VoiceReadoutPrefs,
} from './voice-readout.types';
import { ToastService } from '../../shared/components/toast/toast.service';
import { environment } from '../../../environments/environment';

/**
 * Where the turn is, from the person's point of view.
 *
 * `permission` exists because the browser's mic dialog eats the gesture that
 * opened it: the first hold can never be a real recording, and the UI has to say
 * so instead of appearing broken. `preparing`: the microphone is opening and
 * nothing said now is recorded yet.
 */
export type VexiPipelineState =
  | 'idle'
  | 'preparing'
  | 'permission'
  | 'recording'
  | 'transcribing'
  | 'speaking'
  | 'error';

/**
 * Why the last attempt to speak did not become a message. Each surface says it
 * in its own words; `errorMessage` keeps the short text for the others.
 */
export type VexiVoiceIssue =
  /** The browser just granted the microphone; the hold was spent on its dialog. */
  | 'permission_ready'
  | 'permission_denied'
  | 'no_microphone'
  | 'mic_busy'
  | 'unsupported'
  | 'mic_failed'
  /** Unplugged, or taken by a call, while recording. */
  | 'mic_lost'
  | 'too_short'
  | 'no_speech'
  | 'too_long'
  | 'offline'
  | 'transcription';

/** A synthesized piece of the answer, as the stream delivers it. */
export interface VexiAudioFrame {
  index: number;
  audio_base64: string;
  content_type: string;
  filler?: boolean;
}

/** Latency marks, merged from both sides of the wire. */
export interface VexiVoiceMarks {
  /** Mic up → transcript in hand. The STT leg, measured by the client. */
  releaseToTextMs?: number;
  /** Mic up → first sample audible. This is the number the person feels. */
  perceivedMs?: number;
  /** Mic up → first sample of *content* audible, fillers excluded. */
  contentMs?: number;
  /** Silence between one piece of the answer and the next, in ms (QUI-1541). */
  gapsMs?: number[];
  /** The server's marks, relative to the moment the stream opened. */
  server: Record<string, number>;
}

/**
 * Shortest hold that counts as speech. Below it the recording is discarded
 * without a round trip — a mis-tap must not cost an STT call.
 */
const MIN_TALK_MS = 350;

/** A browser that never announces the start of the recording must not block it. */
const RECORDER_START_TIMEOUT_MS = 1500;

/** Smallest recording worth transcribing. A container header alone exceeds none. */
const MIN_BLOB_BYTES = 1500;

/**
 * How often the recorder hands over a slice.
 *
 * This is the chained-upload interval: while the person is still talking the
 * bytes are already travelling, so on release only the tail is left to send.
 * One second is the compromise — shorter multiplies requests for no gain,
 * longer leaves too much on the critical path.
 */
const CHUNK_INTERVAL_MS = 1000;

/**
 * How long playback waits for a missing index before skipping it.
 *
 * A gap is normal: one failed segment degrades to text-only and its index never
 * arrives. The server hands the segments over in order and only moves past the
 * ones it gave up on, so a later index already means the missing one is lost:
 * waiting for it is only silence.
 */
const HOLE_TOLERANCE_MS = 300;

/**
 * QUI-1540 · Longest wait for one piece of a live conversation. Without it a dead
 * network keeps the piece pending, and the microphone open, forever.
 */
export const CLIP_TIMEOUT_MS = 45_000;

/** Gives up after `CLIP_TIMEOUT_MS`, reported like any other lost connection. */
export function withClipTimeout<T>(): MonoTypeOperatorFunction<T> {
  return timeout({ first: CLIP_TIMEOUT_MS, with: () => throwError(() => ({ status: 0 })) });
}

/** QUI-1541 · A first sentence longer than this starts at its first pause. */
const FIRST_PIECE_CHARS = 40;

/** Minimal valid silent WAV used to unlock HTMLAudioElement inside a user gesture. */
const SILENT_WAV_DATA_URI =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

/** Containers to try, best first. Safari only has the last one. */
const PREFERRED_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
];

interface QueuedAudio {
  url: string;
  filler: boolean;
}

/**
 * Capture and playback for the pipeline voice mode.
 *
 * Owns only what the browser owns: the microphone, the upload of its bytes, and
 * the speaker. It deliberately does **not** dispatch anything — the transcript it
 * returns is sent through the normal chat path, which is the entire premise of
 * the pipeline: a voice turn is a chat turn, so it must not have a second way in.
 *
 * Audio never enters the NgRx store. A base64 mp3 in a reducer is megabytes of
 * non-serialisable-in-practice state and a devtools timeline nobody can read;
 * playback is imperative browser state, like the `HTMLAudioElement` the realtime
 * engine holds.
 */
/**
 * Loudness (0..1) of one window of 8-bit time-domain samples (128 = silence):
 * root mean square, scaled so normal speech fills most of the range.
 */
export function micLevelFromSamples(samples: ArrayLike<number>): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let index = 0; index < samples.length; index++) {
    const centered = (samples[index] - 128) / 128;
    sum += centered * centered;
  }
  const rms = Math.sqrt(sum / samples.length);
  return Math.min(1, Math.max(0, rms * 4));
}

/** The same loudness for samples that already come between -1 and 1. */
export function micLevelFromFloat(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.min(1, Math.sqrt(sum / samples.length) * 4);
}

/** What `getUserMedia` / `MediaRecorder` failed on. */
export function micIssueFrom(error: unknown): VexiVoiceIssue {
  switch ((error as { name?: string } | null)?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'permission_denied';
    case 'NotFoundError':
      return 'no_microphone';
    case 'NotReadableError':
      return 'mic_busy';
    default:
      return 'mic_failed';
  }
}

export function transcriptionIssueFrom(error: unknown): VexiVoiceIssue {
  const status = (error as { status?: number } | null)?.status;
  if (status === 0) return 'offline';
  if (status === 413) return 'too_long';
  return 'transcription';
}

/** Por dónde va la lectura en voz alta. */
export interface VexiReading {
  /** Lo que lee la voz del dispositivo; `null`: la de Vendix, que llega sin su texto. */
  text: string | null;
  /** La frase anterior de la voz del dispositivo: su final pudo oírse también. */
  before: string;
  /** Cuánto lleva sonando `text` o, si es `null`, toda la respuesta. */
  heard_ms: number;
  rate: number;
}

interface DeviceTurn {
  id: string;
  prefs: Pick<VoiceReadoutPrefs, 'voiceURI' | 'rate' | 'volume'>;
  queue: string[];
  /** Lo que ya se tomó del texto, tal cual llegó. */
  taken: string;
  finished: boolean;
  running: boolean;
}

/**
 * Hasta dónde se puede leer ya: el final de la última frase o línea completa.
 * No corta dentro de un bloque de código ni después del número de una lista.
 */
export function speakableEnd(text: string, from: number): number {
  let end = from;
  for (const match of text.slice(from).matchAll(/\n|[^\s\d][.!?…](?=\s)/g)) {
    const at = from + match.index + match[0].length;
    if ((text.slice(0, at).split('```').length - 1) % 2 === 0) end = at;
  }
  return end;
}

/**
 * QUI-1541 · Mientras nada ha sonado, una primera frase larga empieza por su
 * primera pausa (coma, dos puntos). Nunca dentro de una cifra ni de un formato.
 */
export function firstPauseEnd(text: string): number {
  for (const match of text.matchAll(/[^\s\d][,;:](?=\s)/g)) {
    const end = match.index + match[0].length;
    if (end < FIRST_PIECE_CHARS) continue;
    return /[`[\]|]/.test(text.slice(0, end)) ? 0 : end;
  }
  return 0;
}

@Injectable({ providedIn: 'root' })
export class VexiVoicePipelineService {
  private readonly http = inject(HttpClient);
  private readonly safety = inject(VexiVoiceSafetyService);
  private readonly browserSpeech = inject(BrowserSpeechService);
  private readonly spoken = inject(SpokenQueueService);
  private readonly toast = inject(ToastService);
  private readonly baseUrl = `${environment.apiUrl}/store/vexi/voice`;

  /**
   * T14 — why the last answer came as text only: the plan does not include
   * this agent's voice, or the month's reading seconds ran out. `null` while
   * the voice works.
   */
  readonly voiceNotice = signal<string | null>(null);

  readonly state = signal<VexiPipelineState>('idle');
  readonly errorMessage = signal<string | null>(null);
  /** Why the last attempt did not become a message; `null` once a new one starts. */
  readonly issue = signal<VexiVoiceIssue | null>(null);

  /**
   * True once the mic prompt has been answered. The first hold is spent on the
   * dialog, so the UI asks for a second one rather than appearing to do nothing.
   */
  readonly permissionResolved = signal(false);

  /**
   * What the person just said, as the transcriber heard it.
   *
   * The user half of the closed captions. The assistant half comes from the
   * chat facade (`streamingContent()` / `messages()`) — the same text the chat
   * mode renders, because it is the same turn.
   */
  readonly transcript = signal<string | null>(null);

  readonly recording = computed(() => this.state() === 'recording');
  readonly speaking = computed(() => this.state() === 'speaking');
  /** Stream or message turn id currently active for playback, or null when idle. */
  readonly activeTurnId = signal<string | null>(null);
  /** Turn the browser refused to play until the person touches the page. */
  readonly blockedTurnId = signal<string | null>(null);

  /**
   * Loudness of the microphone while recording, 0 (quiet) to 1 (loud). `null`
   * when nothing is being captured or the browser cannot measure it; whoever
   * draws a wave falls back to a generic one then.
   */
  readonly micLevel = signal<number | null>(null);

  readonly marks = signal<VexiVoiceMarks>({ server: {} });

  // --- capture -------------------------------------------------------------

  private recorder: MediaRecorder | null = null;
  /** Changes with every attempt and with `cancelTurn`: a late microphone is closed. */
  private attempt = 0;
  /** Changes only with `cancelTurn`: a late text is dropped. */
  private cancels = 0;
  private captureContext: { conversation_id: number; agent_key: 'vex' } | null =
    null;
  private micStream: MediaStream | null = null;
  private levelContext: AudioContext | null = null;
  private levelFrame: number | null = null;
  private turnId: string | null = null;
  private mimeType = '';
  private recordingStartedAt = 0;
  private releasedAt = 0;
  private uploadedBytes = 0;
  private closing = false;
  private tailParts: Blob[] = [];
  private uploads: Promise<unknown>[] = [];
  private stopped: Promise<void> | null = null;

  // --- playback ------------------------------------------------------------

  /**
   * Which stream's frames are accepted right now.
   *
   * The guard for barge-in. On mic-down the previous turn's EventSource is still
   * open and still emitting audio that was already paid for; dropping by stream
   * id is what keeps that audio from playing over the new question. A generation
   * counter alone would not do it — the old stream would still be "current" until
   * the new one exists, which is a whole transcription later.
   */
  private acceptingStreamId: string | null = null;
  private generation = 0;
  private readonly pending = new Map<number, QueuedAudio>();
  private nextIndex = 0;
  private playing = false;
  /**
   * Two persistent audio elements that take turns: while one plays, the other
   * already holds the next segment, so the change is not heard (QUI-1541).
   *
   * Constructing `new Audio(url)` per segment breaks after ~1 second on Safari,
   * iOS and strict-autoplay Chrome: the initial filler plays while transient
   * user activation is still open, then the LLM runs for several seconds,
   * activation expires, and every subsequent `new Audio().play()` rejects with
   * `NotAllowedError` — silently dropping the entire answer. Unlocking BOTH
   * elements inside the user's click/pointer gesture via `primeAudio()` keeps
   * playback authorised for every segment that follows.
   */
  private player: HTMLAudioElement | null = null;
  private standby: HTMLAudioElement | null = null;
  /** Segment already loaded in `standby`. */
  private standbyUrl: string | null = null;
  /** When the last segment ended, to measure the silence until the next one. */
  private endedAt: number | null = null;
  /** Live answer whose audio the server is still generating or charging. */
  private serverTurn: { stream_id: string; conversation_id: number } | null = null;
  /** Live answers the person silenced: nothing reads them again by itself. */
  private readonly silenced = new Set<string>();
  private currentUrl: string | null = null;
  private cleanupListeners: (() => void) | null = null;
  private holeTimer: ReturnType<typeof setTimeout> | null = null;
  private turnFinished = false;
  /** Respuesta que la voz del dispositivo va leyendo mientras Vex la escribe. */
  private deviceTurn: DeviceTurn | null = null;
  /** Lo que la voz del dispositivo está diciendo y desde cuándo. */
  private utterance: { text: string; before: string; rate: number; since: number } | null = null;
  /** Cuánto ha sonado ya de la respuesta con la voz de Vendix, sin rellenos ni esperas. */
  private heardMs = 0;
  private playingFiller = false;

  constructor() {
    if (typeof window === 'undefined') return;
    // Closing or reloading the page also silences the answer: what never
    // sounded is not charged (QUI-1541).
    const leave = () => {
      if (this.serverTurn) this.interrupt();
    };
    window.addEventListener('pagehide', leave);
    inject(DestroyRef).onDestroy(() =>
      window.removeEventListener('pagehide', leave),
    );
  }

  /**
   * Unlocks the reusable `HTMLAudioElement` synchronously inside a user
   * gesture (click / pointerup / keydown) so delayed multi-segment TTS frames
   * are never blocked by browser autoplay policy.
   */
  primeAudio(): void {
    this.browserSpeech.unlock();
    if (this.playing || typeof Audio === 'undefined') return;
    this.ensurePlayers();
    for (const player of [this.player, this.standby]) {
      if (player) this.unlockPlayer(player);
    }
  }

  private unlockPlayer(player: HTMLAudioElement): void {
    player.muted = true;
    player.src = SILENT_WAV_DATA_URI;
    // Meanwhile it may have become the one that plays, or hold a segment.
    const rest = () => {
      if (this.playing && player === this.player) return;
      player.pause();
      player.muted = false;
    };
    const attempt = player.play();
    if (attempt && typeof attempt.then === 'function')
      void attempt.then(rest, rest);
    else rest();
  }

  /**
   * Synthesizes the filler bank so the first turn does not pay for it.
   *
   * Called when voice mode opens, not on the first turn: a filler that has to be
   * synthesized on demand *is* the latency it exists to hide. Failure is silent —
   * a cold bank costs one slow filler, not a broken mode.
   */
  async warm(): Promise<void> {
    try {
      await firstValueFrom(this.http.post(`${this.baseUrl}/warm`, {}));
    } catch {
      // Intentionally ignored; see above.
    }
  }

  /**
   * Opens the mic and starts recording.
   *
   * Resolves `false` when the attempt was consumed by the permission prompt, so
   * the caller can ask for a second hold instead of leaving the person holding a
   * button that is not recording.
   */
  async startRecording(context?: {
    conversation_id: number;
    agent_key: 'vex';
  }): Promise<boolean> {
    this.safety.invalidate();
    if (this.recorder) return true;
    const attempt = ++this.attempt;
    this.captureContext = context ?? null;

    this.errorMessage.set(null);
    this.issue.set(null);
    // Barge-in: whatever Vexi was saying stops the moment the person starts
    // talking, and the audio still arriving for that turn is dropped.
    this.interrupt();

    this.state.set('preparing');
    if (
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      this.failStart('unsupported');
      return false;
    }

    try {
      // Granted on an earlier visit: there is no dialog, so this hold records.
      if (!this.permissionResolved() && (await this.permissionGranted()))
        this.permissionResolved.set(true);
      if (attempt !== this.attempt) return false;
      const needsPrompt = !this.permissionResolved();
      if (needsPrompt) this.state.set('permission');

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          // Mono and processed: the transcriber wants intelligible speech, not
          // fidelity, and every byte saved is upload time on the critical path.
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      this.permissionResolved.set(true);
      // Cancelled, or another attempt began, while the microphone was opening.
      if (attempt !== this.attempt) {
        stream.getTracks().forEach((track) => track.stop());
        return false;
      }
      this.micStream = stream;

      if (needsPrompt) {
        // The dialog tore the hold apart — the pointer is long gone. Release the
        // mic and let the person start a real turn.
        this.releaseMic();
        this.state.set('idle');
        this.issue.set('permission_ready');
        return false;
      }

      await this.beginCapture();
      return attempt === this.attempt;
    } catch (error) {
      if (attempt === this.attempt) this.failStart(micIssueFrom(error));
      return false;
    }
  }

  private failStart(issue: VexiVoiceIssue): void {
    this.releaseMic();
    this.recorder = null;
    this.state.set('error');
    this.issue.set(issue);
    this.errorMessage.set(
      issue === 'permission_denied'
        ? 'No tengo permiso para usar el micrófono.'
        : 'No pude abrir el micrófono.',
    );
  }

  /** False also where the browser cannot tell: then the first hold asks. */
  private async permissionGranted(): Promise<boolean> {
    try {
      const status = await navigator.permissions.query({
        name: 'microphone' as PermissionName,
      });
      return status.state === 'granted';
    } catch {
      return false;
    }
  }

  /**
   * Closes the recording and returns what was said.
   *
   * Returns null when the turn is not worth a round trip — too short, or too few
   * bytes to contain speech. The buffered chunks on the server are simply
   * abandoned; they expire on their own TTL, so a discarded turn needs no
   * cleanup call and leaves nothing behind.
   */
  async stopRecording(): Promise<string | null> {
    if (!this.recorder) return null;

    const cancels = this.cancels;
    this.releasedAt = Date.now();
    const heldMs = this.releasedAt - this.recordingStartedAt;
    const turnId = this.turnId!;
    const format = this.mimeType;

    this.closing = true;
    if (this.recorder.state !== 'inactive') this.recorder.stop();
    await this.stopped;
    if (cancels !== this.cancels) return null;
    this.releaseMic();

    const tail = this.tailParts.length
      ? new Blob(this.tailParts, { type: format })
      : null;
    const totalBytes = this.uploadedBytes + (tail?.size ?? 0);

    this.recorder = null;
    this.tailParts = [];

    if (heldMs < MIN_TALK_MS || totalBytes < MIN_BLOB_BYTES) {
      this.state.set('idle');
      this.issue.set('too_short');
      return null;
    }

    this.state.set('transcribing');

    try {
      // The chunks uploaded during the recording have to be on the server before
      // the tail asks it to assemble them, or the transcript is missing its
      // opening words.
      await Promise.allSettled(this.uploads);
      this.uploads = [];

      const text = await this.transcribe(turnId, tail, format);
      if (cancels !== this.cancels) return null;
      this.mark({ releaseToTextMs: Date.now() - this.releasedAt });
      this.transcript.set(text || null);

      if (!text) {
        // A hold that caught no speech. Not an error — the person changed their
        // mind, and a failure toast for that is noise.
        this.state.set('idle');
        this.issue.set('no_speech');
        return null;
      }

      // Without this the microphone stayed blocked after dictating whenever the
      // answer was not read aloud: nothing else leaves `transcribing`.
      if (this.state() === 'transcribing') this.state.set('idle');
      return text;
    } catch (error) {
      if (cancels !== this.cancels) return null;
      this.state.set('error');
      this.issue.set(transcriptionIssueFrom(error));
      this.errorMessage.set(
        (error as any)?.error?.message ||
          'No pude entender el audio. Prueba de nuevo.',
      );
      return null;
    }
  }

  /**
   * QUI-1540 · Text of one piece of a live conversation, already recorded. Same
   * endpoint and limits as dictation: it never approves a change.
   */
  transcribeClip(
    clip: Blob,
    context: { conversation_id: number; agent_key: 'vex' },
  ): Promise<string> {
    const form = new FormData();
    form.append('conversation_id', String(context.conversation_id));
    form.append('agent_key', context.agent_key);
    form.append('file', clip, 'live.wav');
    return firstValueFrom(
      this.http
        .post<{ data: { text: string } }>(`${this.baseUrl}/confirmations/transcribe`, form)
        .pipe(
          map((res) => (res.data?.text ?? '').trim()),
          withClipTimeout(),
        ),
    );
  }

  /** Drops the recording without transcribing it. */
  cancelRecording(): void {
    if (!this.recorder) return;

    this.closing = true;
    if (this.recorder.state !== 'inactive') this.recorder.stop();
    this.releaseMic();
    this.recorder = null;
    this.tailParts = [];
    this.uploads = [];
    this.state.set('idle');
  }

  /**
   * The person gave up before the message was sent: drops the microphone that
   * is still opening, the recording, or the text on its way.
   */
  cancelTurn(): void {
    this.attempt++;
    this.cancels++;
    this.cancelRecording();
    if (['preparing', 'permission', 'transcribing'].includes(this.state()))
      this.state.set('idle');
  }

  // --- playback ------------------------------------------------------------

  /**
   * Declares which stream may speak. Everything queued for a previous one is
   * discarded here rather than left to arrive late over the old connection.
   */
  startTurn(streamId: string, conversationId?: number): void {
    // The same answer again (reconnected, or read by the device): not a cut.
    if (this.serverTurn?.stream_id === streamId) this.serverTurn = null;
    this.resetPlayback();
    // Only a live answer keeps generating audio: that is what can be stopped.
    if (conversationId !== undefined)
      this.serverTurn = { stream_id: streamId, conversation_id: conversationId };
    this.acceptingStreamId = streamId;
    this.activeTurnId.set(streamId);
    this.turnFinished = false;
    this.generation++;
  }

  /** Accepts a synthesized segment. Ignores anything from another turn. */
  enqueue(streamId: string, frame: VexiAudioFrame): void {
    if (streamId !== this.acceptingStreamId) return;
    // Already played, skipped or waiting: never twice, never out of order.
    if (frame.index < this.nextIndex || this.pending.has(frame.index)) return;

    const url = URL.createObjectURL(
      this.toBlob(frame.audio_base64, frame.content_type),
    );
    this.pending.set(frame.index, { url, filler: frame.filler === true });
    this.pump();
    this.preloadNext();
  }

  /** Records a server-side latency mark. */
  serverMark(mark: string, ms: number): void {
    this.marks.update((current) => ({
      ...current,
      server: { ...current.server, [mark]: ms },
    }));
  }

  /**
   * No more audio is coming for this turn.
   *
   * Lets playback stop waiting on an index that a failed synthesis means will
   * never arrive, instead of holding the remaining segments behind a gap.
   */
  finishTurn(streamId: string): void {
    if (streamId !== this.acceptingStreamId) return;
    this.turnFinished = true;
    this.clearHoleTimer();
    if (!this.playing && !this.pending.size) {
      this.serverTurn = null;
      this.acceptingStreamId = null;
      this.activeTurnId.set(null);
      if (this.state() === 'speaking') this.state.set('idle');
      return;
    }
    this.pump();
  }

  /**
   * T14 — the answer will not be read aloud. Says why once, with the server's
   * own sentence, and keeps it readable in `voiceNotice` for the surface.
   */
  notice(message: string): void {
    const text = message.trim();
    if (!text) return;
    this.voiceNotice.set(text);
    this.toast.show({ description: text, variant: 'info', duration: 5000 });
  }

  /**
   * QUI-1298 — lee una respuesta con la voz gratuita del navegador/equipo,
   * compartiendo `activeTurnId` y `speaking()` con la ruta de voz Vendix para
   * que Vex, Vexi y `interrupt()` funcionen de forma idéntica.
   */
  async speakWithDevice(
    turnId: string,
    text: string,
    prefs: Pick<VoiceReadoutPrefs, 'voiceURI' | 'rate' | 'volume'>,
  ): Promise<BrowserSpeakResult> {
    this.resetPlayback();
    this.acceptingStreamId = turnId;
    this.activeTurnId.set(turnId);
    this.turnFinished = true;
    const generation = ++this.generation;
    this.state.set('speaking');

    const result = await this.speakInTurn(
      text,
      prefs,
      () => generation === this.generation,
    );

    if (generation === this.generation) this.settleDevice(turnId, result);
    return result;
  }

  /**
   * QUI-1466 · La voz del dispositivo lee cada frase apenas está completa, como
   * la de Vendix: la conversación no espera a que termine toda la respuesta.
   */
  startDeviceTurn(
    turnId: string,
    prefs: Pick<VoiceReadoutPrefs, 'voiceURI' | 'rate' | 'volume'>,
  ): void {
    this.startTurn(turnId);
    this.deviceTurn = {
      id: turnId,
      prefs,
      queue: [],
      taken: '',
      finished: false,
      running: false,
    };
  }

  /** `text`: todo lo escrito hasta ahora, no solo lo nuevo. */
  pushDeviceText(turnId: string, text: string): void {
    const turn = this.deviceTurn;
    if (turn?.id !== turnId || turn.finished || !text.startsWith(turn.taken)) return;
    const end =
      speakableEnd(text, turn.taken.length) ||
      (turn.taken ? 0 : firstPauseEnd(text));
    if (end <= turn.taken.length) return;
    turn.queue.push(text.slice(turn.taken.length, end));
    turn.taken = text.slice(0, end);
    void this.runDeviceTurn(turn);
  }

  /** La respuesta terminó: lee lo que falta. Sin `text`, solo lo que ya tenía. */
  finishDeviceTurn(turnId: string, text?: string): void {
    const turn = this.deviceTurn;
    if (turn?.id !== turnId || turn.finished) return;
    turn.finished = true;
    if (text) {
      // Si el texto final cambió, vale el final: se lee completo.
      if (text.startsWith(turn.taken)) turn.queue.push(text.slice(turn.taken.length));
      else turn.queue = [text];
    }
    void this.runDeviceTurn(turn);
  }

  private async runDeviceTurn(turn: DeviceTurn): Promise<void> {
    if (turn.running) return;
    turn.running = true;
    let result: BrowserSpeakResult | null = null;
    while (turn.queue.length) {
      const text = turn.queue.shift()!;
      if (!stripMarkdownForBrowserSpeech(text)) continue;
      this.state.set('speaking');
      result = await this.speakInTurn(
        text,
        turn.prefs,
        () => this.deviceTurn === turn,
      );
      // La persona la calló o empezó otro turno.
      if (this.deviceTurn !== turn) return;
      if (!result.ok && result.reason !== 'empty') {
        turn.finished = true;
        turn.queue = [];
      }
    }
    turn.running = false;
    if (!turn.finished) return;
    this.deviceTurn = null;
    this.settleDevice(turn.id, result);
  }

  /** Espera a que termine un anuncio de pagos o de cocina; al llegar su turno, ¿todavía hay que leerlo? */
  private speakInTurn(
    text: string,
    prefs: Pick<VoiceReadoutPrefs, 'voiceURI' | 'rate' | 'volume'>,
    wanted: () => boolean,
  ): Promise<BrowserSpeakResult> {
    return this.spoken.turn('vex', async () => {
      if (!wanted()) return { ok: false, reason: 'cancelled' };
      this.utterance = {
        text,
        before: this.utterance?.text ?? '',
        rate: prefs.rate,
        since: Date.now(),
      };
      return this.browserSpeech.speak(text, {
        voiceURI: prefs.voiceURI,
        rate: prefs.rate,
        volume: prefs.volume / 100,
        stripMarkdown: true,
      });
    });
  }

  private settleDevice(turnId: string, result: BrowserSpeakResult | null): void {
    this.acceptingStreamId = null;
    this.activeTurnId.set(null);
    if (this.state() === 'speaking') this.state.set('idle');
    if (!result || result.ok) return;
    if (result.reason === 'blocked') this.blockedTurnId.set(turnId);
    else if (result.reason === 'no_spanish_voice') this.notice(NO_SPANISH_VOICE_MESSAGE);
    else if (result.reason === 'unsupported') this.notice(UNSUPPORTED_BROWSER_SPEECH_MESSAGE);
  }

  /**
   * ¿Se oye la voz ahora mismo? `speaking` sigue encendido mientras la voz
   * arranca y en las esperas entre un pedazo y otro.
   */
  sounding(): boolean {
    if (!this.speaking()) return false;
    if (this.utterance) return this.browserSpeech.isAudible();
    return this.playing && (this.player?.currentTime ?? 0) > 0;
  }

  /** Por dónde va la lectura; `null` si no está hablando. */
  reading(): VexiReading | null {
    if (!this.speaking()) return null;
    if (this.utterance) {
      const { since, ...rest } = this.utterance;
      return { ...rest, heard_ms: Date.now() - since };
    }
    return { text: null, before: '', rate: 1, heard_ms: this.heardMs + this.segmentMs() };
  }

  /** Did the person silence this answer? Then no other voice reads it. */
  wasSilenced(streamId: string): boolean {
    return this.silenced.has(streamId);
  }

  /** Stops playback, drops everything queued and tells the server to stop. */
  interrupt(): void {
    this.acceptingStreamId = null;
    this.activeTurnId.set(null);
    this.resetPlayback();
    if (this.state() === 'speaking') this.state.set('idle');
  }

  // --- internals -----------------------------------------------------------

  /**
   * Measures the microphone loudness for the listening wave. Reads the same
   * stream the recorder uses through an analyser that is never connected to the
   * speakers; the audio that is uploaded is untouched. Any failure only leaves
   * `micLevel` at `null`.
   */
  private startLevelMeter(): void {
    this.stopLevelMeter();
    const stream = this.micStream;
    if (!stream || typeof AudioContext === 'undefined') return;
    try {
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      analyser.fftSize = 256;
      context.createMediaStreamSource(stream).connect(analyser);
      const samples = new Uint8Array(analyser.fftSize);
      this.levelContext = context;
      let last = 0;
      void context.resume().catch(() => undefined);
      const tick = (now: number): void => {
        if (this.levelContext !== context) return;
        this.levelFrame = requestAnimationFrame(tick);
        // ~15 readings per second are enough for a wave and cheap to render.
        if (now - last < 66) return;
        last = now;
        // Suspended, it reads pure silence: say «unknown», not «quiet».
        if (context.state !== 'running') return;
        analyser.getByteTimeDomainData(samples);
        this.micLevel.set(micLevelFromSamples(samples));
      };
      this.levelFrame = requestAnimationFrame(tick);
    } catch {
      this.stopLevelMeter();
    }
  }

  private stopLevelMeter(): void {
    if (this.levelFrame !== null) cancelAnimationFrame(this.levelFrame);
    this.levelFrame = null;
    const context = this.levelContext;
    this.levelContext = null;
    if (context) void context.close().catch(() => undefined);
    this.micLevel.set(null);
  }

  /** Resolves when the recorder is really capturing, never before. */
  private async beginCapture(): Promise<void> {
    this.startLevelMeter();
    this.turnId = this.newTurnId();
    this.mimeType = this.pickMimeType();
    this.uploadedBytes = 0;
    this.closing = false;
    this.tailParts = [];
    this.uploads = [];
    this.recordingStartedAt = Date.now();

    const recorder = new MediaRecorder(
      this.micStream!,
      this.mimeType ? { mimeType: this.mimeType } : undefined,
    );

    this.stopped = new Promise<void>((resolve) => {
      recorder.addEventListener('stop', () => resolve(), { once: true });
    });

    recorder.ondataavailable = (event) => {
      if (!event.data?.size) return;
      // G Vex has an independent toggle. Keep one bounded audio upload and use
      // the authenticated conversation-bound STT adapter, not Vexi-only chunks.
      if (this.captureContext) {
        this.tailParts.push(event.data);
        return;
      }

      // Everything after `stop()` was requested belongs to the tail, which
      // travels with the transcribe call rather than as one more chunk.
      if (this.closing) {
        this.tailParts.push(event.data);
        return;
      }

      this.uploadedBytes += event.data.size;
      this.uploads.push(this.uploadChunk(this.turnId!, event.data));
    };

    const started = new Promise<void>((resolve) => {
      const timeout = setTimeout(resolve, RECORDER_START_TIMEOUT_MS);
      recorder.addEventListener(
        'start',
        () => {
          clearTimeout(timeout);
          resolve();
        },
        { once: true },
      );
    });
    recorder.start(CHUNK_INTERVAL_MS);
    this.recorder = recorder;
    this.micStream!.getAudioTracks()[0]?.addEventListener('ended', () => {
      if (this.recorder !== recorder || this.closing || !this.captureContext) return;
      this.cancelRecording();
      this.issue.set('mic_lost');
    });
    await started;
    // Released or cancelled before it got to record.
    if (this.recorder !== recorder || this.closing) return;
    this.recordingStartedAt = Date.now();
    this.state.set('recording');
  }

  private uploadChunk(turnId: string, blob: Blob): Promise<unknown> {
    const form = new FormData();
    form.append('turn_id', turnId);
    form.append('file', blob, `chunk.${this.extension()}`);

    return firstValueFrom(this.http.post(`${this.baseUrl}/chunk`, form)).catch(
      () => {
        // A dropped slice is a hole in the middle of the recording, which the
        // decoder cannot bridge. Not fatal here: the transcript comes back short
        // or empty and the person is asked to repeat, which beats failing a turn
        // they already finished speaking.
        return null;
      },
    );
  }

  private async transcribe(
    turnId: string,
    tail: Blob | null,
    format: string,
  ): Promise<string> {
    const form = new FormData();
    const context = this.captureContext;
    if (context) {
      form.append('conversation_id', String(context.conversation_id));
      form.append('agent_key', context.agent_key);
    } else form.append('turn_id', turnId);
    if (tail) {
      form.append('file', tail, `tail.${this.extension(format)}`);
    }

    return firstValueFrom(
      this.http
        .post<{
          data: { text: string };
        }>(context ? `${this.baseUrl}/confirmations/transcribe` : `${this.baseUrl}/transcribe`, form)
        .pipe(map((res) => (res.data?.text ?? '').trim())),
    );
  }

  /**
   * Plays in ascending index order, skipping a gap once it is clearly not coming.
   *
   * Strict order matters — the indices are the order the sentences were spoken —
   * but waiting forever for an index that a failed synthesis will never produce
   * would hold the rest of the answer hostage.
   */
  private pump(): void {
    if (this.playing || !this.pending.size) return;

    if (!this.pending.has(this.nextIndex)) {
      if (this.turnFinished) {
        this.nextIndex = Math.min(...this.pending.keys());
      } else {
        this.armHoleTimer();
        return;
      }
    }

    this.clearHoleTimer();

    const next = this.pending.get(this.nextIndex);
    if (!next) return;
    this.pending.delete(this.nextIndex);
    this.nextIndex++;

    this.play(next);
  }

  /** Leaves the next segment loaded in the element that is not playing. */
  private preloadNext(): void {
    const next = this.playing ? this.pending.get(this.nextIndex) : undefined;
    if (!next || !this.standby || this.standbyUrl === next.url) return;
    this.standbyUrl = next.url;
    this.standby.muted = false;
    this.standby.preload = 'auto';
    this.standby.src = next.url;
    this.standby.load();
  }

  private play(item: QueuedAudio, usePreloaded = true): void {
    const generation = this.generation;
    this.ensurePlayers();
    const preloaded = usePreloaded && this.standbyUrl === item.url;
    if (preloaded) [this.player, this.standby] = [this.standby, this.player];
    this.standbyUrl = null;
    const audio = this.player;
    if (!audio) {
      URL.revokeObjectURL(item.url);
      return;
    }

    this.detachListeners();
    if (this.currentUrl) {
      URL.revokeObjectURL(this.currentUrl);
    }

    this.playing = true;
    this.playingFiller = item.filler;
    this.currentUrl = item.url;
    audio.muted = false;
    if (!preloaded) audio.src = item.url;
    this.state.set('speaking');

    if (this.marks().perceivedMs === undefined && this.releasedAt) {
      this.mark({ perceivedMs: Date.now() - this.releasedAt });
    }
    if (
      !item.filler &&
      this.marks().contentMs === undefined &&
      this.releasedAt
    ) {
      this.mark({ contentMs: Date.now() - this.releasedAt });
    }

    const started = () => {
      if (this.endedAt === null) return;
      const gap = Date.now() - this.endedAt;
      this.endedAt = null;
      this.mark({ gapsMs: [...(this.marks().gapsMs ?? []), gap] });
    };
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      this.detachListeners();
      if (this.currentUrl === item.url) {
        this.currentUrl = null;
      }
      URL.revokeObjectURL(item.url);
      // A turn that was interrupted while this segment played must not resume
      // into the next one — that queue belongs to an answer nobody is waiting on.
      if (generation !== this.generation) return;

      this.heardMs += this.segmentMs();
      // The filler covers a wait: what follows it is not a cut of the answer.
      this.endedAt = item.filler ? null : Date.now();
      this.playing = false;

      if (this.pending.size) {
        this.pump();
      } else if (this.turnFinished) {
        this.serverTurn = null;
        this.acceptingStreamId = null;
        this.activeTurnId.set(null);
        this.state.set('idle');
      }
    };

    audio.addEventListener('playing', started);
    audio.addEventListener('ended', finish);
    audio.addEventListener('error', finish);
    this.cleanupListeners = () => {
      audio.removeEventListener('playing', started);
      audio.removeEventListener('ended', finish);
      audio.removeEventListener('error', finish);
    };

    const playResult = audio.play();
    if (playResult && typeof playResult.catch === 'function') {
      void playResult.catch((error: unknown) => {
        if (
          generation === this.generation &&
          !settled &&
          (error as DOMException | null)?.name === 'NotAllowedError'
        ) {
          // Safari authorises each element on its own: the one that was
          // already playing may still be allowed to go on.
          if (preloaded) {
            settled = true;
            this.currentUrl = null;
            [this.player, this.standby] = [this.standby, this.player];
            this.play(item, false);
            return;
          }
          this.blockedTurnId.set(this.activeTurnId());
        }
        // Autoplay refused, or the format is not decodable here. Skipping keeps
        // the rest of the answer audible instead of stalling the queue on it.
        finish();
      });
    }
    this.preloadNext();
  }

  /** Lo que ha sonado del pedazo actual, si es parte de la respuesta. */
  private segmentMs(): number {
    if (!this.playing || this.playingFiller) return 0;
    return (this.player?.currentTime || 0) * 1000;
  }

  private ensurePlayers(): void {
    if (typeof Audio === 'undefined') return;
    this.player ??= new Audio();
    this.standby ??= new Audio();
  }

  private detachListeners(): void {
    if (!this.cleanupListeners) return;
    this.cleanupListeners();
    this.cleanupListeners = null;
  }

  private armHoleTimer(): void {
    if (this.holeTimer) return;
    this.holeTimer = setTimeout(() => {
      this.holeTimer = null;
      if (this.pending.size && !this.pending.has(this.nextIndex)) {
        this.nextIndex = Math.min(...this.pending.keys());
      }
      this.pump();
    }, HOLE_TOLERANCE_MS);
  }

  private clearHoleTimer(): void {
    if (!this.holeTimer) return;
    clearTimeout(this.holeTimer);
    this.holeTimer = null;
  }

  private resetPlayback(): void {
    this.generation++;
    this.stopServerVoice();
    this.deviceTurn = null;
    this.utterance = null;
    this.heardMs = 0;
    this.clearHoleTimer();
    this.detachListeners();
    // El anuncio de un pago o de la cocina no es de Vex: termina de sonar.
    const speaker = this.spoken.owner();
    if (!speaker || speaker === 'vex') this.browserSpeech.stop();

    for (const player of [this.player, this.standby]) {
      if (!player) continue;
      player.pause();
      player.removeAttribute('src');
      player.load();
    }
    this.standbyUrl = null;
    this.endedAt = null;
    if (this.currentUrl) {
      URL.revokeObjectURL(this.currentUrl);
      this.currentUrl = null;
    }
    for (const item of this.pending.values()) URL.revokeObjectURL(item.url);
    this.pending.clear();
    this.nextIndex = 0;
    this.playing = false;
    this.marks.set({ server: {} });
  }

  /**
   * The answer was cut while the server was still ahead of the voice: it stops
   * generating, and what never sounded is not charged. Best effort.
   */
  private stopServerVoice(): void {
    const turn = this.serverTurn;
    if (!turn) return;
    this.serverTurn = null;
    this.silenced.add(turn.stream_id);
    void firstValueFrom(
      this.http.post(
        `${environment.apiUrl}/store/ai-chat/conversations/${turn.conversation_id}/turn/voice/stop`,
        { stream_id: turn.stream_id },
        // It must also go out when the page is closing.
        { keepalive: true },
      ),
    ).catch(() => undefined);
  }

  private releaseMic(): void {
    this.stopLevelMeter();
    this.micStream?.getTracks().forEach((track) => track.stop());
    this.micStream = null;
  }

  private mark(patch: Partial<Omit<VexiVoiceMarks, 'server'>>): void {
    this.marks.update((current) => ({ ...current, ...patch }));
  }

  private pickMimeType(): string {
    if (typeof MediaRecorder === 'undefined') return '';
    return (
      PREFERRED_MIME_TYPES.find((type) =>
        MediaRecorder.isTypeSupported(type),
      ) ?? ''
    );
  }

  /**
   * Container name for the upload filename.
   *
   * The transcription endpoint picks a decoder from the extension, so a wrong
   * one produces a provider error about bytes that were perfectly fine.
   */
  private extension(mimeType = this.mimeType): string {
    const base = mimeType.split(';')[0];
    if (base.includes('mp4')) return 'mp4';
    if (base.includes('ogg')) return 'ogg';
    if (base.includes('mpeg')) return 'mp3';
    return 'webm';
  }

  private toBlob(base64: string, contentType: string): Blob {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: contentType || 'audio/mpeg' });
  }

  private newTurnId(): string {
    // `randomUUID` needs a secure context, which the app has, but a stale
    // hostname over plain http would otherwise throw here rather than degrade.
    return typeof crypto?.randomUUID === 'function'
      ? crypto.randomUUID()
      : `t${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  }
}
