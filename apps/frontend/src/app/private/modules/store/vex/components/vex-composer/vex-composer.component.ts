import {
  type VexiVoiceIssue,
  VexiVoicePipelineService,
} from '../../../../../../core/services/vexi-voice-pipeline.service';
import { VoiceCueService } from '../../../../../../core/services/voice-cue.service';
import { VexiRealtimeService } from '../../../../../../core/services/vexi-realtime.service';
import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { AiUsageStatusService } from '../../../../../../core/services/ai-usage-status.service';
import { mainAiWindow } from '../../../../../../shared/components/ai-usage/ai-usage.util';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import {
  AI_ATTACHMENT_MAX_BYTES,
  AI_ATTACHMENT_MAX_FILES,
  acceptAttribute,
  resolveAttachmentType,
} from '../../../../../../shared/constants/ai-attachments';
import { VexApiService } from '../../services/vex-api.service';
import { VexChatStore } from '../../state/vex-chat.store';
import { VexLiveStore } from '../../state/vex-live.store';
import { VexPresenceStore } from '../../state/vex-presence.store';
import {
  type VexVoiceMoment,
  formatVexElapsed,
  toVexVoiceMoment,
  vexAvatarEndsThread,
} from '../../state/vex-presence.state';
import { VEX_COPY } from '../../vex-copy';
import { VexPresenceComponent } from '../vex-presence/vex-presence.component';
import { VexVoiceStageComponent } from '../vex-voice-stage/vex-voice-stage.component';
import { VexUsageBarComponent } from '../vex-usage-bar/vex-usage-bar.component';

const MAX_LINES = 8;
/** How long the floating notice above the box stays up. */
const NOTICE_MS = 4500;
/** Why a voice message was not sent, and what to do: it takes longer to read. */
const VOICE_NOTICE_MS = 9000;
/** Sliding this far from the press, releasing cancels instead of sending. */
const CANCEL_SLIDE_PX = 80;
/** While these last the box belongs to the voice: there is nothing to type. */
const CAPTURE_MOMENTS: readonly VexVoiceMoment[] = [
  'preparing_mic',
  'listening_voice',
  'transcribing',
];
/** A press shorter than this is a tap, not «hold to dictate». */
const SHORT_TAP_MS = 400;
const MAX_FILES = AI_ATTACHMENT_MAX_FILES;
const MAX_FILE_BYTES = AI_ATTACHMENT_MAX_BYTES;
/** Same accept list as the server; drops and pastes bypass the input's `accept`. */
const ACCEPT_ATTRIBUTE = acceptAttribute();

function isAcceptedFile(file: File): boolean {
  return resolveAttachmentType(file.type, file.name) !== null;
}

interface StagedFile {
  local_id: string;
  name: string;
  size_bytes: number;
  status: 'uploading' | 'ready' | 'error';
  attachment_id?: string;
  error?: string;
}

@Component({
  selector: 'vendix-vex-composer',
  standalone: true,
  imports: [
    ButtonComponent,
    IconComponent,
    VexPresenceComponent,
    VexUsageBarComponent,
    VexVoiceStageComponent,
  ],
  host: { '(document:keydown.escape)': 'onEscape()' },
  template: `
    <div class="w-full">
      <!-- ONE status line: what Vex is doing on the left, context use and
           the store's AI usage on the right. The Vex avatar is drawn here only when the thread does not
           already end with it (one avatar on screen, never two). -->
      <div
        class="mb-2 px-2 min-h-8 flex items-center justify-between gap-3"
        data-testid="vex-composer-status"
      >
        <div class="relative flex-1 min-w-0 flex items-center gap-2">
          <vendix-vex-presence
            variant="chip"
            [live]="true"
            [quiet]="!!voice_moment()"
            [mark]="!avatar_in_thread() && !voice_moment()"
          />
          @if (store.voice_mode()) {
            <span
              class="min-w-0 truncate text-xs text-text-secondary"
              data-testid="vex-composer-voice"
              >{{ store.voice_in_use() }}</span
            >
          }
        </div>
        @let pct = store.context_percent();
        @if (pct !== null) {
          <div
            class="shrink-0 flex items-center gap-2 text-xs"
            data-testid="vex-composer-context"
          >
            @if (store.context_warning()) {
              <!-- Phones keep the line to one row: the warning colour and the
                   tooltip carry it; the text is for wider screens and readers. -->
              <span class="text-warning sr-only sm:not-sr-only" role="status">{{
                copy.context_warning
              }}</span>
            }
            <span
              role="meter"
              class="inline-flex items-center gap-1.5 whitespace-nowrap"
              [class]="store.context_warning() ? 'text-warning' : 'text-text-secondary'"
              aria-valuemin="0"
              aria-valuemax="100"
              [attr.aria-valuenow]="pct"
              [attr.aria-label]="copy.context_label(pct)"
              [attr.title]="contextTitle()"
            >
              <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true">
                <circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" stroke-opacity="0.25" stroke-width="2.5" />
                <circle
                  cx="10"
                  cy="10"
                  r="8"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.5"
                  stroke-linecap="round"
                  transform="rotate(-90 10 10)"
                  [attr.stroke-dasharray]="ringDash(pct)"
                />
              </svg>
              <!-- Near the AI cap the usage bar needs the room: phones keep the ring. -->
              <span
                [class]="usage_alert() ? 'hidden sm:inline' : ''"
                data-testid="vex-composer-context-text"
                >{{ copy.context_label(pct) }}</span
              >
            </span>
          </div>
        }
        <vendix-vex-usage-bar />
      </div>
      @if (staged().length > 0) {
        <div class="flex flex-wrap gap-2 mb-2" [attr.aria-label]="copy.attachments_label">
          @for (file of staged(); track file.local_id) {
            <span
              class="inline-flex items-center gap-2 max-w-full pl-3 pr-1.5 py-1.5 rounded-xl border text-xs"
              [class.border-border]="file.status !== 'error'"
              [class.bg-surface]="file.status !== 'error'"
              [class.border-error]="file.status === 'error'"
              [class.bg-error/10]="
                file.status === 'error'
              "
            >
              @if (file.status === 'uploading') {
                <app-icon name="loader-2" [size]="14" [spin]="true"></app-icon>
              } @else {
                <app-icon name="file" [size]="14"></app-icon>
              }
              <span
                class="truncate max-w-40 text-text-primary"
                [attr.title]="file.error || file.name"
              >
                {{ file.name }}
              </span>
              <app-button
                class="shrink-0"
                variant="ghost"
                size="sm"
                customClasses="!w-8 !h-8 !px-0 !rounded-lg text-text-secondary"
                [ariaLabel]="copy.remove_aria(file.name)"
                (clicked)="removeStaged(file.local_id)"
              >
                <app-icon slot="icon" name="x" [size]="14"></app-icon>
              </app-button>
            </span>
          }
        </div>
      }
      <!-- Voice mode needs no extra banner: the waves button is filled and the
           box gets the primary ring; «Hablando» lives in the status line above
           and «Detener» on the message being read. Nothing below the box
           appears or hides, so the buttons never move under the finger. -->
      <div class="relative">
      <!-- Always on the page: a screen reader only announces what changes inside
           a region it already knew. -->
      <div
        class="absolute bottom-full left-2 right-2 mb-2 z-20"
        role="status"
        aria-live="polite"
      >
      @if (notice(); as message) {
        <div
          class="flex items-start gap-2 rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface)] shadow-lg px-3 py-2 text-xs text-[var(--color-text-primary)]"
          data-testid="vex-composer-notice"
        >
          <app-icon name="info" [size]="14" class="shrink-0 mt-px text-[var(--color-text-secondary)]" />
          <span class="flex-1 min-w-0">{{ message }}</span>
          <button
            type="button"
            class="shrink-0 -m-1 p-1 rounded-full text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]"
            [attr.aria-label]="copy.notice_close"
            (click)="dismissNotice()"
          >
            <app-icon name="x" [size]="14" />
          </button>
        </div>
      }
      </div>
      <div
        [class]="
          store.voice_mode()
            ? 'rounded-3xl bg-[var(--color-surface)] border border-[var(--color-primary)] ring-2 ring-[rgba(var(--color-primary-rgb),0.22)] shadow-lg px-3 py-2 flex flex-wrap items-end gap-1.5 sm:gap-2 transition-all'
            : 'rounded-3xl bg-[var(--color-surface)] border border-[var(--color-border)] shadow-lg px-3 py-2 flex flex-wrap items-end gap-1.5 sm:gap-2 transition-all'
        "
      >
        @if (voice_moment(); as moment) {
          <vendix-vex-voice-stage
            class="basis-full"
            [moment]="moment"
            [hint]="voice_hint()"
            [level]="presence.mic_level()"
            [elapsed]="elapsed()"
            [reading_aloud]="presence.reading_aloud()"
          />
        }
        @if (live.active()) {
          <!-- While it is on, whether the microphone hears is always written
               here, whatever Vex is doing. -->
          <div
            class="basis-full flex flex-wrap items-center gap-2"
            data-testid="vex-live-controls"
          >
            <span
              class="flex-1 min-w-max inline-flex items-center gap-2 px-1 text-sm font-semibold text-text-primary"
              data-testid="vex-live-mic"
            >
              <span
                class="w-2.5 h-2.5 shrink-0 rounded-full"
                [class]="
                  live_mic_open()
                    ? 'bg-[var(--color-error)] animate-pulse motion-reduce:animate-none'
                    : 'bg-[var(--color-text-secondary)]'
                "
                aria-hidden="true"
              ></span>
              {{ live_mic_label() }}
            </span>
            <button
              type="button"
              class="min-h-11 px-3 rounded-full inline-flex items-center gap-1.5 text-sm font-semibold border border-[var(--color-border)] text-text-primary select-none [-webkit-tap-highlight-color:transparent] disabled:opacity-40"
              [disabled]="live.phase() === 'opening'"
              data-testid="vex-live-mute"
              (click)="live.toggleMute()"
            >
              <app-icon [name]="live.muted() ? 'mic' : 'mic-off'" [size]="16" />
              {{ live.muted() ? liveCopy.unmute : liveCopy.mute }}
            </button>
            <button
              type="button"
              class="min-h-11 px-3 rounded-full inline-flex items-center gap-1.5 text-sm font-semibold bg-text-primary text-background select-none [-webkit-tap-highlight-color:transparent]"
              [attr.aria-label]="liveCopy.end_aria"
              data-testid="vex-live-end"
              (click)="live.stop()"
            >
              <app-icon name="x" [size]="16" />
              {{ liveCopy.end }}
            </button>
          </div>
        }
        @if (capturing()) {
          <button
            type="button"
            [class]="
              cancel_armed()
                ? 'min-h-10 px-3 rounded-full flex items-center gap-1.5 text-sm font-semibold select-none [-webkit-tap-highlight-color:transparent] bg-text-primary text-background'
                : 'min-h-10 px-3 rounded-full flex items-center gap-1.5 text-sm font-semibold select-none [-webkit-tap-highlight-color:transparent] border border-[var(--color-border)] text-text-primary'
            "
            [attr.aria-label]="copy.voice_cancel_aria"
            data-testid="vex-composer-voice-cancel"
            (click)="cancelVoice()"
          >
            <app-icon name="x" [size]="16" />
            {{ copy.voice_cancel }}
          </button>
          <span class="flex-1" aria-hidden="true"></span>
        }
        @if (voice_moment() === 'speaking' && stop_reading_here()) {
          <app-button
            class="basis-full"
            variant="outline"
            size="sm"
            data-testid="vex-composer-stop-reading"
            (clicked)="presence.stopReading()"
          >
            <app-icon name="square" [size]="12" slot="icon" />
            {{ presenceCopy.stop_reading }}
          </app-button>
        }
        <input
          #file_input
          type="file"
          class="hidden"
          multiple
          [attr.accept]="accept"
          [attr.aria-label]="copy.attach"
          (change)="onFilesPicked($event)"
        />
        <button
          type="button"
          [attr.aria-label]="copy.attach"
          [attr.title]="copy.attach_title"
          [disabled]="store.is_agent_typing()"
          (click)="file_input.click()"
          [class.hidden]="capturing()"
          class="w-10 h-10 shrink-0 rounded-full flex items-center justify-center text-text-secondary hover:text-text-primary transition-colors disabled:opacity-40 select-none [-webkit-touch-callout:none] [-webkit-tap-highlight-color:transparent]"
        >
          <app-icon name="plus" [size]="20"></app-icon>
        </button>

        <textarea
          #input
          rows="1"
          [class.hidden]="capturing()"
          class="flex-1 min-w-0 resize-none bg-transparent outline-none border-0 py-2 text-text-primary placeholder:text-text-secondary"
          [attr.placeholder]="copy.placeholder"
          [attr.aria-label]="copy.message_label"
          [value]="text()"
          (input)="onInput($event)"
          (keydown)="onKeydown($event)"
          (paste)="onPaste($event)"
        ></textarea>

        @if (live.active()) {
          <!-- The microphone is already open: nothing to hold. -->
        } @else if (voiceEnabled()) {
          <!-- Micrófono = solo entrada: transcribe lo que dice la persona; la
               respuesta sigue en texto salvo que el modo voz (ondas) esté activo. -->
          <button
            type="button"
            [class]="
              pipeline.recording()
                ? 'touch-none select-none [-webkit-touch-callout:none] [-webkit-tap-highlight-color:transparent] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary w-10 h-10 shrink-0 rounded-full flex items-center justify-center transition-colors disabled:opacity-40 bg-[var(--color-error)] text-white animate-pulse'
                : 'touch-none select-none [-webkit-touch-callout:none] [-webkit-tap-highlight-color:transparent] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary w-10 h-10 shrink-0 rounded-full flex items-center justify-center transition-colors disabled:opacity-40 text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]'
            "
            (contextmenu)="$event.preventDefault()"
            (selectstart)="$event.preventDefault()"
            [disabled]="
              store.is_agent_typing() || pipeline.state() === 'transcribing'
            "
            [attr.aria-label]="copy.hold_to_dictate"
            title="Mantén presionado para dictar (solo entrada)"
            [attr.aria-pressed]="pipeline.recording()"
            (pointerdown)="voiceDown($event)"
            (pointermove)="voiceMove($event)"
            (pointerup)="voiceUp($event)"
            (pointercancel)="voiceCancel()"
            (keydown.space)="voiceDown($event)"
            (keyup.space)="voiceUp($event)"
            (keydown.enter)="voiceDown($event)"
            (keyup.enter)="voiceUp($event)"
          >
            <!-- Transcribing: the button is disabled and the indicator says
                 «Pasando a texto»; no second loader here. -->
            <app-icon
              [name]="pipeline.recording() ? 'square' : 'mic'"
              [size]="19"
            />
          </button>
        } @else {
          <button
            type="button"
            disabled
            aria-disabled="true"
            class="w-10 h-10 shrink-0 rounded-full flex items-center justify-center text-text-secondary opacity-40 cursor-not-allowed"
            [attr.aria-label]="copy.dictate_aria"
            [attr.title]="copy.soon"
          >
            <app-icon name="mic" [size]="19" />
          </button>
        }

        <!-- Icono de ondas = modo voz: mientras esté activo, cada respuesta de
             Vex se sintetiza automáticamente y se reproduce completa. -->
        @if (!live.active()) {
        <button
          type="button"
          [class]="
            store.voice_mode()
              ? 'touch-none select-none [-webkit-touch-callout:none] [-webkit-tap-highlight-color:transparent] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary w-10 h-10 shrink-0 rounded-full flex items-center justify-center transition-all bg-[var(--color-primary)] text-[var(--color-text-on-primary)] shadow-sm'
              : 'touch-none select-none [-webkit-touch-callout:none] [-webkit-tap-highlight-color:transparent] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary w-10 h-10 shrink-0 rounded-full flex items-center justify-center transition-all text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:bg-[rgba(var(--color-primary-rgb),0.08)]'
          "
          (contextmenu)="$event.preventDefault()"
          [attr.aria-pressed]="store.voice_mode()"
          [attr.aria-label]="
            store.voice_mode()
              ? 'Desactivar modo voz'
              : 'Activar modo voz (respuestas automáticas con audio)'
          "
          [title]="
            store.voice_mode()
              ? 'Modo voz activo (clic para desactivar)'
              : 'Modo voz: escuchar respuestas automáticamente'
          "
          (click)="toggleVoiceMode()"
        >
          <app-icon name="audio-lines" [size]="19" />
        </button>
        }

        @if (store.is_agent_typing()) {
          @if (can_send()) {
            <button
              type="button"
              class="w-10 h-10 shrink-0 rounded-full flex items-center justify-center bg-primary text-on-primary transition-opacity hover:opacity-90 select-none [-webkit-touch-callout:none] [-webkit-tap-highlight-color:transparent]"
              [attr.aria-label]="copy.send"
              data-testid="vex-composer-send-while-resuming"
              (click)="send()"
            >
              <app-icon name="send" [size]="18"></app-icon>
            </button>
          }
          <!-- The ONLY «Detener» for a running answer (the thread no longer
               repeats it): it takes the send button's place. -->
          <button
            type="button"
            class="w-10 h-10 shrink-0 rounded-full flex items-center justify-center bg-text-primary text-background transition-opacity hover:opacity-90 select-none [-webkit-touch-callout:none] [-webkit-tap-highlight-color:transparent]"
            [attr.aria-label]="copy.stop_aria"
            [attr.title]="copy.stop"
            data-testid="vex-composer-stop"
            (click)="store.stopStream()"
          >
            <app-icon name="square" [size]="14"></app-icon>
          </button>
        } @else if (can_send()) {
          <button
            type="button"
            class="w-10 h-10 shrink-0 rounded-full flex items-center justify-center bg-primary text-on-primary transition-opacity hover:opacity-90 select-none [-webkit-touch-callout:none] [-webkit-tap-highlight-color:transparent]"
            [attr.aria-label]="copy.send"
            (click)="send()"
          >
            <app-icon name="send" [size]="18"></app-icon>
          </button>
        } @else if (voiceEnabled() && !live.active() && !capturing()) {
          <!-- With nothing written there is nothing to send: this place starts
               the live conversation. -->
          <button
            type="button"
            class="w-10 h-10 shrink-0 rounded-full flex items-center justify-center bg-primary text-on-primary transition-opacity hover:opacity-90 select-none [-webkit-touch-callout:none] [-webkit-tap-highlight-color:transparent]"
            [attr.aria-label]="liveCopy.start_aria"
            [attr.title]="liveCopy.start_title"
            data-testid="vex-live-start"
            (click)="startLive()"
          >
            <app-icon name="headphones" [size]="19"></app-icon>
          </button>
        }
      </div>
      </div>
      <p class="mt-2 text-center text-xs text-text-secondary">
        {{ copy.disclaimer }}
      </p>
    </div>
  `,
})
export class VexComposerComponent {
  protected readonly copy = VEX_COPY.composer;
  protected readonly accept = ACCEPT_ATTRIBUTE;
  protected readonly pipeline = inject(VexiVoicePipelineService);
  private readonly realtime = inject(VexiRealtimeService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  readonly voiceEnabled = signal(false);
  private voiceHeld = false;
  private voiceDownAt = 0;
  private voiceDownPoint: { x: number; y: number } | null = null;
  /** The spoken turn in progress; an answer from an older one is ignored. */
  private voiceAttempt = 0;
  /** The turn came from the microphone: its moments are drawn in big. */
  private readonly voice_turn = signal(false);
  /** The finger slid away: releasing now cancels. */
  protected readonly cancel_armed = signal(false);
  /**
   * Floating notice above the box (mic denied, dictation errors, «hold to
   * dictate»). It overlays instead of taking a row under the input, so it
   * never shifts the buttons; it hides by itself after a few seconds.
   * Recording and transcribing are already shown by the voice indicator.
   */
  readonly notice = signal<string | null>(null);
  private notice_timer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    void this.realtime
      .voiceConsentEnabled()
      .then((enabled) => this.voiceEnabled.set(enabled));
    effect(() => {
      if (this.pipeline.issue() !== 'mic_lost') return;
      untracked(() => {
        if (this.voiceHeld) this.failVoice(this.issueText('mic_lost'));
      });
    });
    effect(() => {
      const notice = this.live.notice();
      if (!notice) return;
      untracked(() => {
        this.live.clearNotice();
        this.showNotice(notice.text, notice.sticky ? null : VOICE_NOTICE_MS);
      });
    });
    effect(() => {
      const text = this.live.unsent();
      if (text === null) return;
      untracked(() => {
        this.live.clearUnsent();
        this.addToDraft(text);
      });
    });
    this.destroyRef.onDestroy(() => {
      this.voiceHeld = false;
      // A text on its way is still sent, as always; anything earlier is dropped.
      if (this.pipeline.state() !== 'transcribing') this.pipeline.cancelTurn();
      if (this.notice_timer) clearTimeout(this.notice_timer);
    });
  }

  /** `duration: null` stays until it is closed. */
  showNotice(message: string, duration: number | null = NOTICE_MS): void {
    if (this.notice_timer) clearTimeout(this.notice_timer);
    this.notice_timer = null;
    this.notice.set(message);
    if (duration === null) return;
    this.notice_timer = setTimeout(() => this.dismissNotice(), duration);
  }

  dismissNotice(): void {
    if (this.notice_timer) clearTimeout(this.notice_timer);
    this.notice_timer = null;
    this.notice.set(null);
  }

  /** Tooltip with the estimated tokens; empty until the first answer. */
  readonly contextTitle = computed(() => {
    const budget = this.store.active_context_budget();
    return budget
      ? this.copy.context_title(
          budget.estimated_input_tokens,
          budget.context_window_tokens,
        )
      : null;
  });

  /** `stroke-dasharray` of the ring (circumference = 2π·8). */
  ringDash(percent: number): string {
    const circumference = 2 * Math.PI * 8;
    return `${(circumference * percent) / 100} ${circumference}`;
  }

  toggleVoiceMode(): void {
    this.dismissNotice();
    this.store.toggleVoiceMode();
  }

  startLive(): void {
    this.dismissNotice();
    this.voice_turn.set(false);
    void this.live.start();
  }

  voiceDown(event: Event): void {
    event.preventDefault();
    if (
      this.live.active() ||
      (event as KeyboardEvent).repeat ||
      this.voiceHeld ||
      !this.voiceEnabled() ||
      this.store.is_agent_typing() ||
      this.pipeline.state() === 'transcribing'
    )
      return;
    this.dismissNotice();
    this.voiceDownAt = Date.now();
    this.cues.unlock();
    if (this.store.voice_mode()) this.pipeline.primeAudio();
    this.voiceHeld = true;
    this.cancel_armed.set(false);
    const pointer = event as PointerEvent;
    this.voiceDownPoint = null;
    if (pointer.pointerId !== undefined) {
      this.voiceDownPoint = { x: pointer.clientX, y: pointer.clientY };
      (event.currentTarget as HTMLElement).setPointerCapture?.(
        pointer.pointerId,
      );
    }
    this.voice_turn.set(true);
    this.presence.notePreparing(true);
    void this.openMicrophone(++this.voiceAttempt);
  }

  /** «Te escucho, habla» and its sound come only once the audio is recording. */
  private async openMicrophone(attempt: number): Promise<void> {
    const conversation_id = await this.store.ensureVoiceConversation();
    if (attempt !== this.voiceAttempt) return;
    if (!conversation_id) return this.failVoice(this.copy.voice_no_chat);
    if (this.store.activeNumericId() !== conversation_id)
      return this.failVoice(this.copy.voice_interrupted);
    const started = await this.pipeline.startRecording({
      conversation_id,
      agent_key: 'vex',
    });
    if (attempt !== this.voiceAttempt) return;
    this.presence.notePreparing(false);
    if (started) this.cues.play('start');
    else this.failVoice(this.issueText(this.pipeline.issue()));
  }

  voiceMove(event: PointerEvent): void {
    const from = this.voiceDownPoint;
    if (!this.voiceHeld || !from) return;
    this.cancel_armed.set(
      Math.hypot(event.clientX - from.x, event.clientY - from.y) >
        CANCEL_SLIDE_PX,
    );
  }

  /**
   * The browser took the gesture away (system swipe, incoming call). Release
   * the hold too: otherwise a recording still being prepared would start with
   * no finger on the button and the next tap would send it.
   */
  voiceCancel(): void {
    if (!this.voiceHeld) return;
    // The permission dialog takes the gesture on phones: it is not a failure.
    if (this.pipeline.state() === 'permission') this.voiceHeld = false;
    else this.failVoice(this.copy.voice_interrupted);
  }

  /** The person gives up: slides away, presses Esc or uses «Cancelar». */
  cancelVoice(): void {
    this.failVoice(this.copy.voice_cancelled);
  }

  protected onEscape(): void {
    if (this.capturing()) this.cancelVoice();
  }

  voiceUp(event: Event): void {
    event.preventDefault();
    if (!this.voiceHeld) return;
    if (this.cancel_armed()) return this.cancelVoice();
    this.voiceHeld = false;
    // The dialog is open: `openMicrophone` says what to do once it is answered.
    if (this.pipeline.state() === 'permission') return;
    if (!this.pipeline.recording())
      return this.failVoice(
        Date.now() - this.voiceDownAt < SHORT_TAP_MS
          ? this.copy.voice_hint
          : this.copy.voice_not_ready,
      );
    if (this.store.voice_mode()) this.pipeline.primeAudio();
    void this.sendRecording(this.voiceAttempt, this.store.active_id());
  }

  private async sendRecording(
    attempt: number,
    conversation: string | null,
  ): Promise<void> {
    const pending = this.pipeline.stopRecording();
    this.cues.play('end');
    const text = await pending;
    if (attempt !== this.voiceAttempt) return;
    if (!text) return this.failVoice(this.issueText(this.pipeline.issue()));
    if (
      this.store.active_id() !== conversation ||
      (this.store.is_agent_typing() && !this.is_resuming())
    ) {
      // Never lose what was said: it stays written for the person to send.
      this.failVoice(this.copy.voice_left_written);
      this.addToDraft(text);
      return;
    }
    this.presence.noteReceived();
    // Micrófono = solo entrada: envía por el flujo normal del store, que
    // responde en texto salvo cuando el modo voz (ondas) está activo.
    this.store.sendMessage(text);
  }

  /** Leaves what was said written, below what the box already had. */
  private addToDraft(text: string): void {
    const draft = [this.text().trim(), text].filter(Boolean).join('\n');
    // The box may be hidden until the next render, with no height to adjust.
    afterNextRender(() => this.prefill(draft), { injector: this.injector });
  }

  /** Ends the spoken turn without sending it and says why. Never in silence. */
  private failVoice(message: string): void {
    this.voiceAttempt++;
    this.voiceHeld = false;
    this.cancel_armed.set(false);
    this.voice_turn.set(false);
    this.presence.notePreparing(false);
    this.pipeline.cancelTurn();
    this.showNotice(message, VOICE_NOTICE_MS);
  }

  /** The server explains its own refusals (plan, AI quota); the rest is ours. */
  private issueText(issue: VexiVoiceIssue | null): string {
    const server = this.pipeline.errorMessage();
    if (issue === 'transcription' && typeof server === 'string') return server;
    return this.copy.voice_issue[issue ?? 'mic_failed'];
  }

  readonly store = inject(VexChatStore);
  protected readonly presence = inject(VexPresenceStore);
  protected readonly live = inject(VexLiveStore);
  protected readonly liveCopy = VEX_COPY.live;
  protected readonly live_mic_open = computed(
    () => !this.live.muted() && !this.live.paused(),
  );
  protected readonly live_mic_label = computed(() =>
    this.live.muted()
      ? this.liveCopy.mic_muted
      : this.live.paused()
        ? this.liveCopy.mic_paused
        : this.live.phase() === 'opening'
          ? VEX_COPY.presence.preparing_mic
          : this.liveCopy.mic_open,
  );
  private readonly cues = inject(VoiceCueService);
  protected readonly presenceCopy = VEX_COPY.presence;
  /**
   * What the big indicator shows: the moments of a spoken turn and, in voice
   * mode, those of every turn. `null` = the usual box and status line.
   */
  protected readonly voice_moment = computed(() =>
    this.voice_turn() || this.store.voice_mode() || this.live.active()
      ? toVexVoiceMoment(this.presence.state())
      : null,
  );
  protected readonly capturing = computed(() => {
    // Live, the box stays: hearing a voice must not move anything.
    if (this.live.active()) return false;
    const moment = this.voice_moment();
    return moment !== null && CAPTURE_MOMENTS.includes(moment);
  });
  protected readonly elapsed = computed(() =>
    formatVexElapsed(this.presence.recording_seconds()),
  );
  protected readonly voice_hint = computed(() => {
    const hints = this.copy.voice_moment_hint;
    const moment = this.voice_moment();
    if (!moment) return '';
    if (this.cancel_armed()) return hints.cancel_armed;
    if (this.pipeline.state() === 'permission') return hints.permission;
    if (this.live.active()) {
      const live = this.liveCopy.hint;
      if (this.live.paused()) return live.paused;
      if (moment === 'preparing_mic') return live.preparing_mic;
      if (moment === 'listening_voice') return live.listening_voice;
      if (moment === 'transcribing') return live.transcribing;
      if (moment === 'speaking' && !this.live.muted()) return live.speaking;
    }
    if (moment === 'speaking')
      return this.presence.reading_aloud()
        ? hints.speaking_voice
        : hints.speaking_writing;
    if (moment === 'thinking') return this.store.stream_progress() || hints.thinking;
    return hints[moment];
  });
  /** The message being read has its own «Detener»; here only when it is off screen. */
  protected readonly stop_reading_here = computed(
    () =>
      this.presence.reading_aloud() &&
      this.presence.speaking_message_id() === null,
  );
  private readonly usage = inject(AiUsageStatusService);
  /** The usage bar also says when the AI renews, so the line gets tight. */
  protected readonly usage_alert = computed(
    () => (mainAiWindow(this.usage.pool())?.level ?? 'ok') !== 'ok',
  );
  /** The thread ends with a Vex message: its avatar is already on screen. */
  protected readonly avatar_in_thread = computed(() =>
    vexAvatarEndsThread(this.store.active_conversation()?.messages ?? []),
  );
  private readonly api = inject(VexApiService);
  private readonly toast = inject(ToastService);
  private readonly input =
    viewChild.required<ElementRef<HTMLTextAreaElement>>('input');

  readonly text = signal('');
  readonly staged = signal<StagedFile[]>([]);

  private readonly uploading = computed(() =>
    this.staged().some((f) => f.status === 'uploading'),
  );
  private readonly ready_ids = computed(() =>
    this.staged()
      .filter((f) => f.status === 'ready' && f.attachment_id)
      .map((f) => f.attachment_id as string),
  );

  private readonly is_resuming = computed(() =>
    typeof this.store.is_resuming === 'function'
      ? this.store.is_resuming()
      : false,
  );

  readonly can_send = computed(
    () =>
      (this.text().trim().length > 0 || this.ready_ids().length > 0) &&
      (!this.store.is_agent_typing() || this.is_resuming()) &&
      !this.uploading(),
  );

  onInput(event: Event): void {
    const value = (event.target as HTMLTextAreaElement).value;
    this.text.set(value);
    if (value.length > 0) this.presence.noteTyping();
    else this.presence.clearTyping();
    this.resize();
  }

  /** Leaves a question written, ready to review and send. */
  prefill(text: string): void {
    this.text.set(text);
    this.input().nativeElement.value = text;
    this.resize();
  }

  onKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.shiftKey) return;
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    this.send();
  }

  send(): void {
    if (!this.can_send()) return;
    const ids = this.ready_ids();
    const text = this.text().trim() || this.copy.attached_default;
    this.presence.clearTyping();
    this.voice_turn.set(false);
    this.store.sendMessage(text, ids);
    this.text.set('');
    this.staged.set([]);
    this.input().nativeElement.value = '';
    this.resize();
  }

  onFilesPicked(event: Event): void {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    this.addFiles(files);
  }

  /** Whether attaching is currently allowed (same gate as the "+" button). */
  readonly can_attach = computed(() => !this.store.is_agent_typing());

  onPaste(event: ClipboardEvent): void {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!files.length) return; // plain text paste: leave it alone
    event.preventDefault();
    this.addFiles(files);
  }

  /**
   * Single entry for the "+" picker, drag-and-drop and paste: same limits,
   * same upload, same staged preview. Invalid files toast, the rest attach.
   */
  addFiles(files: File[]): void {
    if (!files.length || !this.can_attach()) return;

    const room = MAX_FILES - this.staged().length;
    if (room <= 0) {
      this.toast.warning(this.copy.max_files(MAX_FILES));
      return;
    }
    for (const file of files.slice(0, room)) {
      if (!isAcceptedFile(file)) {
        this.toast.warning(
          this.copy.not_allowed(file.name || this.copy.file_fallback),
        );
        continue;
      }
      if (file.size > MAX_FILE_BYTES) {
        this.toast.warning(this.copy.too_big(file.name));
        continue;
      }
      void this.uploadOne(file);
    }
    if (files.length > room) {
      this.toast.warning(this.copy.only_attached(room));
    }
  }

  removeStaged(local_id: string): void {
    this.staged.update((list) => list.filter((f) => f.local_id !== local_id));
  }

  private uploadOne(file: File): Promise<void> {
    const local_id = crypto.randomUUID();
    this.staged.update((list) => [
      ...list,
      {
        local_id,
        name: file.name,
        size_bytes: file.size,
        status: 'uploading' as const,
      },
    ]);
    const conversation_id = this.store.active_id();
    const numeric = conversation_id ? Number(conversation_id) : NaN;
    return firstValueFrom(
      this.api.uploadAttachment(
        file,
        Number.isFinite(numeric) ? numeric : undefined,
      ),
    )
      .then((attachment) => {
        this.staged.update((list) =>
          list.map((f) =>
            f.local_id === local_id
              ? {
                  ...f,
                  status: 'ready' as const,
                  attachment_id: attachment.attachment_id,
                }
              : f,
          ),
        );
      })
      .catch((error) => {
        const message = extractApiErrorMessage(error);
        this.staged.update((list) =>
          list.map((f) =>
            f.local_id === local_id
              ? { ...f, status: 'error' as const, error: message }
              : f,
          ),
        );
        this.toast.error(message, this.copy.attach_failed);
      });
  }

  private resize(): void {
    const el = this.input().nativeElement;
    el.style.height = 'auto';
    const line = parseFloat(getComputedStyle(el).lineHeight) || 24;
    const max = line * MAX_LINES;
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
  }
}
