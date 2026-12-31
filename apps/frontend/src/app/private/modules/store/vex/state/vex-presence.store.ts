import { DestroyRef, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { VexiVoicePipelineService } from '../../../../../core/services/vexi-voice-pipeline.service';
import { VexChatStore } from './vex-chat.store';
import { VexLiveStore } from './vex-live.store';
import {
  VEX_RECEIVED_MS,
  VEX_TYPING_IDLE_MS,
  VexPresenceState,
  resolveSpokenMessageId,
  resolveVexPresence,
} from './vex-presence.state';

/**
 * The single presence state of Vex (`silent`, `listening_*`, `transcribing`,
 * `thinking`, `speaking`…), shared by the header badge, the composer chip and the thread.
 *
 * Sources: keystrokes (`noteTyping`, emitted by the composer), dictation and
 * read-aloud (`VexiVoicePipelineService`, read only) and the turn in flight
 * (`VexChatStore`). Provided by `VexPageComponent`, next to `VexChatStore`.
 */
@Injectable()
export class VexPresenceStore {
  private readonly destroyRef = inject(DestroyRef);
  private readonly chat = inject(VexChatStore);
  private readonly pipeline = inject(VexiVoicePipelineService);
  private readonly live = inject(VexLiveStore);

  private readonly _typing = signal(false);
  private readonly _recording_seconds = signal(0);
  private typing_timer: ReturnType<typeof setTimeout> | null = null;
  private readonly _preparing = signal(false);
  private readonly _received = signal(false);
  private received_timer: ReturnType<typeof setTimeout> | null = null;

  /** Seconds of the current dictation (0 outside listening_voice). */
  readonly recording_seconds = this._recording_seconds.asReadonly();

  private readonly last_message = computed(() => {
    const messages = this.chat.active_conversation()?.messages ?? [];
    return messages.length ? messages[messages.length - 1] : null;
  });

  private readonly streaming_text = computed(() => {
    const message = this.last_message();
    return (
      !!message &&
      message.role === 'agent' &&
      !!message.streaming &&
      (message.content.length > 0 || (message.blocks?.length ?? 0) > 0)
    );
  });

  private readonly tool_running = computed(() => {
    const message = this.last_message();
    return (
      !!message &&
      message.role === 'agent' &&
      (message.tool_steps ?? []).some((step) => step.status === 'running')
    );
  });

  readonly state = computed<VexPresenceState>(() =>
    resolveVexPresence({
      preparing:
        this._preparing() ||
        this.live.phase() === 'opening' ||
        this.pipeline.state() === 'preparing' ||
        this.pipeline.state() === 'permission',
      recording: this.pipeline.recording() || this.live.phase() === 'hearing',
      transcribing:
        this.pipeline.state() === 'transcribing' || this.live.transcribing(),
      received: this._received(),
      voice_speaking: this.pipeline.speaking(),
      agent_typing: this.chat.is_agent_typing(),
      streaming_text: this.streaming_text(),
      tool_running: this.tool_running(),
      typing: this._typing(),
      live: !this.live.active()
        ? null
        : this.live.muted() || this.live.paused()
          ? 'muted'
          : 'ready',
    }),
  );

  /** True when the answer is being read aloud (not just written). */
  readonly reading_aloud = computed(() => this.pipeline.speaking());

  /** Message highlighted in the thread while it is read aloud: the one that sounds. */
  readonly speaking_message_id = computed<string | null>(() =>
    resolveSpokenMessageId(
      this.pipeline.speaking(),
      this.chat.spoken_message_id(),
      (this.chat.active_conversation()?.messages ?? []).map((m) => m.id),
    ),
  );

  /** Microphone loudness (0..1) while dictating or in a live conversation; `null` when it cannot be measured. */
  readonly mic_level = computed(() =>
    this.live.active() ? this.live.level() : this.pipeline.micLevel(),
  );

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.clearTyping();
      this.clearReceived();
    });
    effect(() => {
      if (this.live.sent() > 0) untracked(() => this.noteReceived());
    });
    // The dictation timer lives here so every badge shows the same mm:ss.
    effect((onCleanup) => {
      if (this.state() !== 'listening_voice') {
        this._recording_seconds.set(0);
        return;
      }
      const started = Date.now();
      this._recording_seconds.set(0);
      const interval = setInterval(() => {
        this._recording_seconds.set(Math.floor((Date.now() - started) / 1000));
      }, 500);
      onCleanup(() => clearInterval(interval));
    });
  }

  /** A key was pressed in the composer: "listening" until ~1.2 s of quiet. */
  noteTyping(): void {
    this._typing.set(true);
    if (this.typing_timer) clearTimeout(this.typing_timer);
    this.typing_timer = setTimeout(() => {
      this.typing_timer = null;
      this._typing.set(false);
    }, VEX_TYPING_IDLE_MS);
  }

  /** The composer was emptied or sent: back to quiet right away. */
  clearTyping(): void {
    if (this.typing_timer) {
      clearTimeout(this.typing_timer);
      this.typing_timer = null;
    }
    this._typing.set(false);
  }

  /** From the press until the microphone is open (or the attempt ends). */
  notePreparing(preparing: boolean): void {
    this._preparing.set(preparing);
    if (preparing) this.clearReceived();
  }

  /** What the person said is already in the chat. */
  noteReceived(): void {
    this.clearReceived();
    this._received.set(true);
    this.received_timer = setTimeout(() => this.clearReceived(), VEX_RECEIVED_MS);
  }

  private clearReceived(): void {
    if (this.received_timer) clearTimeout(this.received_timer);
    this.received_timer = null;
    this._received.set(false);
  }

  /** Stops the read-aloud playback. */
  stopReading(): void {
    this.pipeline.interrupt();
  }
}
