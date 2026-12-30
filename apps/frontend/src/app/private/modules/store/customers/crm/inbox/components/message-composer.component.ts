import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
  ElementRef,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Subject, filter, firstValueFrom, takeUntil } from 'rxjs';
import { IconComponent, ToastService, formatFileSize } from '../../../../../../../shared/components';
import { parseApiError, readApiErrorStatus } from '../../../../../../../core/utils/parse-api-error';
import { ERROR_MESSAGES } from '../../../../../../../core/utils/error-messages';
import { CrmInboxService, CrmQuickRepliesService } from '../crm-inbox.service';
import {
  CrmAttachmentType,
  CrmConversation,
  CrmMessage,
  CrmQuickReply,
  CrmTemplateInput,
  CrmUploadedAttachment,
} from '../crm-inbox.interface';
import { newClientRequestId } from '../crm-inbox.utils';
import {
  ATTACHMENT_ACCEPT,
  CAPTION_MAX_LENGTH,
  attachmentProblem,
  goesAlone,
} from '../crm-attachment.utils';
import { VOICE_NOTE_MAX_SECONDS, VoiceRecorder } from '../voice-recorder';
import {
  filterQuickReplies,
  insertQuickReply,
  slashToken,
} from '../crm-quick-replies.utils';
import { TemplatePickerModalComponent } from './template-picker-modal.component';

type ComposerMode = 'message' | 'note';

/** QUI-1524 · File chosen, or voice note recorded, but not sent yet. */
interface PendingAttachment {
  type: CrmAttachmentType;
  file: File;
  /** Local URL of a photo, video or sticker, to look at it before sending. */
  preview: string | null;
  /** Shown when there is no preview. */
  icon: string;
  title: string;
  /** Size of a file, length of a voice note. */
  detail: string;
  /** An audio or a sticker is its own send: the text of the box never changes it. */
  requestId?: string;
}

const ATTACHMENT_ICONS: Record<CrmAttachmentType, string> = {
  image: 'image',
  video: 'video',
  audio: 'music-2',
  document: 'file-text',
  sticker: 'sticker',
};

/** 0:07, 4:59. */
function clock(seconds: number): string {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

const MAX_LENGTH = 4096;
/** Rows of the «/» list; typing narrows it. */
const MAX_SUGGESTIONS = 8;

/**
 * Used by the customer profile «Link de pago» (QUI-1219 r2 H4). The composer
 * no longer offers the payment link or the quotation (QUI-1254).
 */
export const WINDOW_CLOSED_LINK_HINT =
  'Fuera de la ventana de 24 h el link de pago y la cotización no se envían como texto libre: usa una plantilla aprobada.';

/**
 * WhatsApp outside its 24 h window: only approved templates can go out.
 * Shared with the customer profile «Link de pago» (QUI-1219 r5 H17).
 */
export function isWhatsappWindowClosed(
  conversation: Pick<CrmConversation, 'channel' | 'window_open'>,
): boolean {
  return conversation.channel === 'whatsapp' && !conversation.window_open;
}

/** Changes when the customer writes again, which reopens the window. */
function windowKey(conversation: CrmConversation): string {
  return `${conversation.id}:${conversation.last_inbound_at}`;
}

/** From this size a failed upload without an answer may be a proxy's limit. */
const HEAVY_FILE_BYTES = 20 * 1024 * 1024;
const HEAVY_FILE_TEXT =
  'No se pudo subir el archivo. Puede ser muy pesado o haber fallado la conexión: revisa tu internet o elige uno más liviano.';

/**
 * A proxy may stop a heavy file before the API can explain it. The browser
 * hides that answer when it has no CORS headers: it arrives without a status.
 */
function sendErrorText(error: unknown, uploading: File | null): string {
  const parsed = parseApiError(error);
  if (parsed.errorCode) return parsed.userMessage;
  const status = readApiErrorStatus(error);
  if (status === 413) return ERROR_MESSAGES['CRM_INBOX_013'];
  return status === null && uploading && uploading.size > HEAVY_FILE_BYTES
    ? HEAVY_FILE_TEXT
    : parsed.userMessage;
}

/**
 * Reply box of a conversation: free text, WhatsApp template or internal note.
 * The payment link and the quotation live in their modules and in the
 * customer profile, not here (QUI-1254).
 *
 * Each draft keeps one `client_request_id` until it is accepted, so a double
 * click or a retry after a network error never sends twice.
 *
 * QUI-1524: one photo, video or document per message, with the text as its caption.
 * The file is uploaded when it is sent, not when it is chosen. An audio and a
 * sticker go alone (WhatsApp gives them no caption): the text of the box stays.
 */
@Component({
  selector: 'app-crm-message-composer',
  standalone: true,
  imports: [
    FormsModule,
    IconComponent,
    TemplatePickerModalComponent,
  ],
  providers: [VoiceRecorder],
  host: {
    '(document:click)': 'closeAttachMenu($event)',
    '(keydown.escape)': 'attachMenuOpen.set(false)',
  },
  template: `
    <div class="border-t border-[var(--color-border)] bg-surface p-3">
      <div class="mb-2 flex items-center gap-2" role="tablist" aria-label="Tipo de mensaje">
        <button
          type="button"
          role="tab"
          class="inline-flex h-8 items-center gap-1 rounded-full px-3 text-xs font-semibold"
          [class]="mode() === 'message' ? 'bg-primary/10 text-primary-on-tint border border-primary/25' : 'border border-transparent text-[var(--color-text-secondary)] hover:bg-primary/5'"
          [attr.aria-selected]="mode() === 'message'"
          [disabled]="voice.active()"
          (click)="mode.set('message')"
        >
          <app-icon name="message-circle" [size]="12"></app-icon>
          Responder
        </button>
        <button
          type="button"
          role="tab"
          class="inline-flex h-8 items-center gap-1 rounded-full px-3 text-xs font-semibold"
          [class]="mode() === 'note' ? 'bg-warning/10 text-warning border border-warning/25' : 'border border-transparent text-[var(--color-text-secondary)] hover:bg-warning/5'"
          [attr.aria-selected]="mode() === 'note'"
          [disabled]="voice.active()"
          (click)="mode.set('note')"
        >
          <app-icon name="sticky-note" [size]="12"></app-icon>
          Nota interna
        </button>
      </div>

      @if (mode() === 'message' && windowClosed()) {
        <div
          class="mb-2 flex items-start gap-2 rounded-xl border border-warning/25 bg-warning/10 p-2 text-xs text-[var(--color-text-primary)]"
          role="status"
        >
          <app-icon name="clock" [size]="14" class="mt-0.5 shrink-0 text-warning"></app-icon>
          <span>
            Pasaron más de 24 horas desde el último mensaje del cliente. En
            WhatsApp solo puedes enviarle una plantilla aprobada.
            @if (canReply()) {
              <button
                type="button"
                class="-my-2 py-2 font-semibold text-primary underline underline-offset-2 disabled:opacity-50"
                data-testid="window-closed-templates"
                [disabled]="sending()"
                (click)="templateOpen.set(true)"
              >Elegir plantilla</button>
            }
          </span>
        </div>
      }

      @if (showSuggestions()) {
        <div
          class="mb-2 max-h-64 overflow-y-auto rounded-xl border border-[var(--color-border)] bg-surface p-1 shadow-sm"
          role="listbox"
          aria-label="Respuestas rápidas"
          data-testid="quick-replies-popover"
        >
          @if (quickRepliesLoading()) {
            <p class="flex items-center gap-2 px-3 py-2 text-xs text-[var(--color-text-secondary)]" role="status">
              <app-icon name="loader-2" [size]="12" [spin]="true"></app-icon>
              Cargando respuestas rápidas…
            </p>
          } @else if (suggestions().length === 0) {
            <p class="px-3 py-2 text-xs text-[var(--color-text-secondary)]" data-testid="quick-replies-empty">
              @if ((quickReplies() ?? []).length === 0) {
                Aún no hay respuestas rápidas. Créalas con el botón «Respuestas rápidas» de la Bandeja.
              } @else {
                Ninguna respuesta coincide con «/{{ slash()?.query }}».
              }
            </p>
          } @else {
            @for (reply of suggestions(); track reply.id; let i = $index) {
              <button
                type="button"
                role="option"
                class="flex w-full flex-col items-start gap-0.5 rounded-lg px-3 py-2 text-left hover:bg-primary/5"
                [class.bg-primary/10]="i === activeSuggestion()"
                [attr.aria-selected]="i === activeSuggestion()"
                [attr.data-testid]="'quick-reply-' + reply.id"
                (mousedown)="$event.preventDefault()"
                (click)="pickQuickReply(reply)"
              >
                <span class="flex w-full items-center gap-2 text-sm font-semibold text-[var(--color-text-primary)]">
                  <span class="text-primary">/{{ reply.shortcut }}</span>
                  <span class="truncate">{{ reply.title }}</span>
                  @if (reply.category) {
                    <span class="ml-auto shrink-0 rounded-full border border-[var(--color-border)] px-2 text-xs font-normal text-[var(--color-text-secondary)]">
                      {{ reply.category }}
                    </span>
                  }
                </span>
                <span class="line-clamp-1 text-xs text-[var(--color-text-secondary)]">{{ reply.body }}</span>
              </button>
            }
          }
        </div>
      }

      @if (mode() === 'message' && attachment(); as pending) {
        <div
          class="mb-2 flex flex-wrap items-center gap-3 rounded-xl border border-[var(--color-border)] bg-surface p-2"
          data-testid="attachment-preview"
        >
          @if (pending.preview && pending.type === 'video') {
            <!-- «#t» makes Safari paint a first frame. -->
            <video
              class="h-40 w-60 max-w-full rounded-lg bg-black object-contain"
              controls
              playsinline
              preload="metadata"
              aria-label="Video por enviar"
              [src]="pending.preview + '#t=0.1'"
              (error)="dropPreview(pending)"
            ></video>
          } @else if (pending.preview) {
            <img
              [src]="pending.preview"
              [alt]="pending.type === 'sticker' ? 'Sticker por enviar' : 'Foto por enviar'"
              class="h-14 w-14 shrink-0 rounded-lg"
              [class]="pending.type === 'sticker' ? 'object-contain' : 'object-cover'"
            />
          } @else {
            <span class="flex h-14 w-14 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <app-icon [name]="pending.icon" [size]="24"></app-icon>
            </span>
          }
          <div class="min-w-0 flex-1">
            <p class="truncate text-sm font-semibold text-[var(--color-text-primary)]" [title]="pending.title">
              {{ pending.title }}
            </p>
            <p class="text-xs text-[var(--color-text-secondary)]" role="status">
              {{ sending() ? 'Enviando…' : pending.detail }}
            </p>
            @if (attachmentError(); as problem) {
              <p class="text-xs text-error" role="alert" data-testid="attachment-error">{{ problem }}</p>
            }
          </div>
          <button
            type="button"
            class="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-[var(--color-text-secondary)] hover:bg-primary/5 disabled:opacity-50"
            [attr.aria-label]="uploading() ? 'Cancelar envío' : 'Quitar archivo'"
            [title]="uploading() ? 'Cancelar envío' : 'Quitar archivo'"
            [disabled]="sending() && !uploading()"
            (click)="removeAttachment()"
          >
            <app-icon name="x" [size]="16"></app-icon>
          </button>
        </div>
      }

      @if (voice.active()) {
        <div
          class="flex items-center gap-2 rounded-xl border border-[var(--color-border)] bg-surface p-2"
          role="group"
          aria-label="Nota de voz"
          data-testid="voice-bar"
        >
          <button
            type="button"
            class="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-error hover:bg-error/10 disabled:opacity-50"
            aria-label="Cancelar grabación"
            title="Cancelar grabación"
            [disabled]="finishingVoice()"
            (click)="voice.cancel()"
          >
            <app-icon name="trash-2" [size]="16"></app-icon>
          </button>
          @if (voice.state() === 'recording') {
            <span class="h-2 w-2 shrink-0 animate-pulse rounded-full bg-error" aria-hidden="true"></span>
          }
          @if (voice.state() === 'recording' || voice.state() === 'stopped') {
            <span class="shrink-0 text-sm font-semibold tabular-nums text-[var(--color-text-primary)]" data-testid="voice-time">{{ voiceTime() }}</span>
          }
          <span class="min-w-0 flex-1 text-xs text-[var(--color-text-secondary)]" role="status" data-testid="voice-status">
            {{ voiceStatus() }}
          </span>
          <button
            type="button"
            class="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-primary text-on-primary hover:bg-primary/90 disabled:opacity-50"
            aria-label="Enviar nota de voz"
            title="Enviar nota de voz"
            [disabled]="!voice.longEnough() || finishingVoice()"
            (click)="sendVoice()"
          >
            <app-icon name="send" [size]="16"></app-icon>
          </button>
        </div>
      }
      <div
        [class.hidden]="voice.active()"
        class="flex items-end gap-2 rounded-xl border p-2 focus-within:ring-2"
        [class]="mode() === 'note' ? 'border-warning/25 bg-warning/5 focus-within:ring-warning/20' : 'border-[var(--color-border)] bg-surface focus-within:ring-primary/20'"
      >
        @if (mode() === 'message' && canAttach()) {
          <div class="relative shrink-0" data-attach-menu>
            <button
              type="button"
              class="flex h-10 w-10 items-center justify-center rounded-md text-primary hover:bg-primary/10 disabled:opacity-50"
              aria-label="Adjuntar archivo"
              title="Adjuntar foto, video, audio, documento o sticker"
              aria-haspopup="menu"
              [attr.aria-expanded]="attachMenuOpen()"
              [disabled]="textDisabled()"
              (click)="attachMenuOpen.set(!attachMenuOpen())"
            >
              <app-icon name="paperclip" [size]="16"></app-icon>
            </button>
            @if (attachMenuOpen()) {
              <div
                class="absolute bottom-full left-0 z-20 mb-2 w-44 rounded-xl border border-[var(--color-border)] bg-surface p-1 shadow-md"
                role="menu"
                aria-label="Adjuntar"
              >
                <button
                  type="button"
                  role="menuitem"
                  class="flex h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-sm text-[var(--color-text-primary)] hover:bg-primary/5"
                  (click)="attachMenuOpen.set(false); photoInput.click()"
                >
                  <app-icon name="image" [size]="16" class="text-primary"></app-icon>
                  Foto
                </button>
                <button
                  type="button"
                  role="menuitem"
                  class="flex h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-sm text-[var(--color-text-primary)] hover:bg-primary/5"
                  (click)="attachMenuOpen.set(false); videoInput.click()"
                >
                  <app-icon name="video" [size]="16" class="text-primary"></app-icon>
                  Video
                </button>
                <button
                  type="button"
                  role="menuitem"
                  class="flex h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-sm text-[var(--color-text-primary)] hover:bg-primary/5"
                  (click)="attachMenuOpen.set(false); audioInput.click()"
                >
                  <app-icon name="music-2" [size]="16" class="text-primary"></app-icon>
                  Audio
                </button>
                <button
                  type="button"
                  role="menuitem"
                  class="flex h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-sm text-[var(--color-text-primary)] hover:bg-primary/5"
                  (click)="attachMenuOpen.set(false); documentInput.click()"
                >
                  <app-icon name="file-text" [size]="16" class="text-primary"></app-icon>
                  Documento
                </button>
                <button
                  type="button"
                  role="menuitem"
                  class="flex h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-sm text-[var(--color-text-primary)] hover:bg-primary/5"
                  (click)="attachMenuOpen.set(false); stickerInput.click()"
                >
                  <app-icon name="sticker" [size]="16" class="text-primary"></app-icon>
                  Sticker
                </button>
              </div>
            }
            <input
              #photoInput
              type="file"
              class="hidden"
              data-testid="photo-input"
              [accept]="accept.image"
              (change)="onFile('image', photoInput)"
            />
            <input
              #videoInput
              type="file"
              class="hidden"
              data-testid="video-input"
              [accept]="accept.video"
              (change)="onFile('video', videoInput)"
            />
            <input
              #audioInput
              type="file"
              class="hidden"
              data-testid="audio-input"
              [accept]="accept.audio"
              (change)="onFile('audio', audioInput)"
            />
            <input
              #documentInput
              type="file"
              class="hidden"
              data-testid="document-input"
              [accept]="accept.document"
              (change)="onFile('document', documentInput)"
            />
            <input
              #stickerInput
              type="file"
              class="hidden"
              data-testid="sticker-input"
              [accept]="accept.sticker"
              (change)="onFile('sticker', stickerInput)"
            />
          </div>
        }
        <textarea
          #textarea
          class="max-h-40 min-h-10 flex-1 resize-none bg-transparent px-1 py-2 text-sm text-[var(--color-text-primary)] placeholder:text-[var(--color-text-secondary)] focus:outline-none disabled:cursor-not-allowed"
          rows="1"
          [attr.maxlength]="maxLength()"
          [attr.aria-label]="mode() === 'note' ? 'Nota interna' : 'Mensaje'"
          [placeholder]="placeholder()"
          [disabled]="textDisabled()"
          [ngModel]="draft()"
          (ngModelChange)="onDraft($event)"
          (keydown)="onKeydown($event)"
        ></textarea>
        @if (mode() === 'message' && canUseTemplates()) {
          <button
            type="button"
            class="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-primary hover:bg-primary/10 disabled:opacity-50"
            [class.bg-primary/10]="windowClosed()"
            aria-label="Enviar plantilla"
            title="Enviar plantilla"
            [disabled]="!canReply() || sending()"
            (click)="templateOpen.set(true)"
          >
            <app-icon name="file-text" [size]="16"></app-icon>
          </button>
        }
        @if (canRecord()) {
          <button
            type="button"
            class="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-primary text-on-primary hover:bg-primary/90"
            aria-label="Grabar nota de voz"
            title="Grabar nota de voz"
            (click)="recordVoice()"
          >
            <app-icon name="mic" [size]="16"></app-icon>
          </button>
        } @else {
          <button
            type="button"
            class="flex h-10 w-10 shrink-0 items-center justify-center rounded-md disabled:opacity-50"
            [class]="mode() === 'note' ? 'bg-warning/10 text-warning hover:bg-warning/15' : 'bg-primary text-on-primary hover:bg-primary/90'"
            [attr.aria-label]="mode() === 'note' ? 'Guardar nota' : 'Enviar mensaje'"
            [disabled]="!canSubmit()"
            (click)="submit()"
          >
            @if (sending()) {
              <app-icon name="loader-2" [size]="16" [spin]="true"></app-icon>
            } @else {
              <app-icon [name]="mode() === 'note' ? 'sticky-note' : 'send'" [size]="16"></app-icon>
            }
          </button>
        }
      </div>
      <p class="mt-1 text-xs text-[var(--color-text-secondary)]">
        @if (!canReply()) {
          No tienes permiso para responder en esta bandeja.
        } @else if (mode() === 'note') {
          Solo la ve tu equipo; el cliente no la recibe.
        } @else if (windowClosed()) {
          Usa «Enviar plantilla» para escribirle.
        } @else if (voice.active()) {
          Nada se envía hasta que toques enviar.
        } @else if (keepsText()) {
          {{ attachment()?.type === 'sticker' ? 'El sticker sale solo' : 'El audio sale solo' }}; tu texto se queda aquí.
        } @else if (captionTooLong()) {
          <span class="text-error" data-testid="caption-too-long">El texto que acompaña un archivo admite hasta 1.024 caracteres. Acórtalo para enviar.</span>
        } @else {
          Ctrl + Enter para enviar · escribe «/» para usar una respuesta rápida.
        }
      </p>
    </div>

    <app-crm-template-picker-modal
      [(isOpen)]="templateOpen"
      [conversationId]="conversation().id"
      [sending]="sending()"
      (picked)="sendTemplate($event)"
    ></app-crm-template-picker-modal>
  `,
})
export class MessageComposerComponent {
  private readonly inbox = inject(CrmInboxService);
  private readonly quickRepliesApi = inject(CrmQuickRepliesService);
  private readonly toast = inject(ToastService);
  private readonly textarea = viewChild<ElementRef<HTMLTextAreaElement>>('textarea');

  readonly conversation = input.required<CrmConversation>();
  readonly canReply = input(false);
  /** A message or note was accepted by the API. */
  readonly sent = output<CrmMessage>();

  protected readonly voice = inject(VoiceRecorder);
  protected readonly accept = ATTACHMENT_ACCEPT;
  protected readonly mode = signal<ComposerMode>('message');
  protected readonly draft = signal('');
  protected readonly sending = signal(false);
  protected readonly templateOpen = signal(false);

  protected readonly attachMenuOpen = signal(false);
  protected readonly attachment = signal<PendingAttachment | null>(null);
  protected readonly attachmentError = signal<string | null>(null);
  /** Already stored: a retry of the send does not upload it again. */
  private uploaded: CrmUploadedAttachment | null = null;
  /** Changes with the conversation: a slow upload never touches the next chat. */
  private sendRun = 0;
  /** The file is on its way to the API; the message does not exist yet. */
  protected readonly uploading = signal(false);
  /** Run whose upload the person cancelled. */
  private readonly cancelledRun = new Subject<number>();
  /** Window (conversation + last customer message) the API already rejected. */
  private readonly rejectedWindow = signal<string | null>(null);

  /** QUI-1218 · Active quick replies, loaded the first time «/» is typed. */
  protected readonly quickReplies = signal<CrmQuickReply[] | null>(null);
  protected readonly quickRepliesLoading = signal(false);
  protected readonly activeSuggestion = signal(0);
  /** Escape closes the list until the draft changes. */
  private readonly suggestionsDismissed = signal(false);
  private requestId = newClientRequestId();
  /** Separate from the text draft: a template is a different send. */
  private templateRequestId = newClientRequestId();
  /** Content sent with `templateRequestId`: another content is another send. */
  private templatePayload = '';

  /** Only the id: a refreshed copy of the same conversation keeps the draft. */
  private readonly conversationId = computed(() => this.conversation().id);

  /** The window may close with the chat open; then the API says so. */
  protected readonly windowClosed = computed(
    () =>
      isWhatsappWindowClosed(this.conversation()) ||
      this.rejectedWindow() === windowKey(this.conversation()),
  );

  protected readonly canAttach = computed(
    () => this.conversation().channel === 'whatsapp' && !this.windowClosed(),
  );

  /** Like WhatsApp: the microphone takes the place of «send» while there is nothing to send. */
  protected readonly canRecord = computed(
    () =>
      this.mode() === 'message' &&
      this.canAttach() &&
      !this.textDisabled() &&
      !this.attachment() &&
      !this.draft().trim(),
  );

  protected readonly finishingVoice = signal(false);
  protected readonly voiceTime = computed(() => clock(this.voice.seconds()));
  protected readonly voiceStatus = computed(() => {
    switch (this.voice.state()) {
      case 'starting':
        return 'Permite el uso del micrófono…';
      case 'preparing':
        return 'Preparando el micrófono…';
      case 'recording':
        return 'Grabando…';
      default:
        if (!this.voice.longEnough()) return 'La grabación se detuvo muy pronto. Descártala y graba otra.';
        return this.voice.seconds() >= VOICE_NOTE_MAX_SECONDS
          ? 'Llegó al máximo de 5 minutos. Envíala o descártala.'
          : 'La grabación se detuvo. Envíala o descártala.';
    }
  });

  private readonly sendsAttachment = computed(
    () => this.mode() === 'message' && this.attachment() !== null,
  );

  /** An audio or a sticker: it takes no text. */
  private readonly sendsAlone = computed(() => {
    const pending = this.attachment();
    return this.sendsAttachment() && pending !== null && goesAlone(pending.type);
  });

  /** Text in the box that does not go with the file. */
  protected readonly keepsText = computed(() => this.sendsAlone() && this.draft().trim().length > 0);

  protected readonly maxLength = computed(() =>
    this.sendsAttachment() && !this.sendsAlone() ? CAPTION_MAX_LENGTH : MAX_LENGTH,
  );

  /** Text written before choosing the file. */
  protected readonly captionTooLong = computed(
    () =>
      this.sendsAttachment() &&
      !this.sendsAlone() &&
      this.draft().trim().length > CAPTION_MAX_LENGTH,
  );

  protected readonly canUseTemplates = computed(
    () => this.conversation().channel === 'whatsapp',
  );

  protected readonly textDisabled = computed(
    () =>
      !this.canReply() ||
      this.sending() ||
      (this.mode() === 'message' && this.windowClosed()),
  );

  protected readonly canSubmit = computed(
    () =>
      !this.textDisabled() &&
      !this.captionTooLong() &&
      (this.sendsAttachment() || this.draft().trim().length > 0),
  );

  protected readonly slash = computed(() =>
    this.textDisabled() ? null : slashToken(this.draft()),
  );

  protected readonly showSuggestions = computed(
    () => this.slash() !== null && !this.suggestionsDismissed(),
  );

  protected readonly suggestions = computed(() => {
    const token = this.slash();
    const replies = this.quickReplies();
    if (!token || !replies) return [];
    return filterQuickReplies(replies, token.query).slice(0, MAX_SUGGESTIONS);
  });

  protected readonly placeholder = computed(() => {
    if (this.mode() === 'note') return 'Escribe una nota para tu equipo…';
    if (this.windowClosed()) return 'Usa una plantilla para escribirle';
    if (this.attachment() && !this.sendsAlone()) return 'Agrega un texto (opcional)…';
    return 'Escribe un mensaje…';
  });

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.sendRun++;
      this.clearAttachment();
    });
    // A reply created, edited or deleted in the manager: the «/» list reloads.
    effect(() => {
      void this.quickRepliesApi.version();
      untracked(() => this.quickReplies.set(null));
    });
    // A different conversation starts a fresh draft.
    effect(() => {
      void this.conversationId();
      untracked(() => {
        this.resetDraft();
        this.voice.cancel();
        this.clearAttachment();
        this.attachMenuOpen.set(false);
        this.sendRun++;
        this.sending.set(false);
        this.uploading.set(false);
        this.templateRequestId = newClientRequestId();
        this.templateOpen.set(false);
      });
    });
    effect(() => {
      if (this.showSuggestions() && this.quickReplies() === null) {
        untracked(() => void this.loadQuickReplies());
      }
    });
  }

  protected onDraft(value: string): void {
    // An edited body is a new send: never let the API dedupe it onto the old one.
    if (value.trim() !== this.draft().trim()) this.requestId = newClientRequestId();
    if (value !== this.draft()) {
      this.suggestionsDismissed.set(false);
      this.activeSuggestion.set(0);
    }
    this.draft.set(value);
  }

  protected onKeydown(event: KeyboardEvent): void {
    if (this.showSuggestions() && this.handleSuggestionKey(event)) return;
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void this.submit();
    }
  }

  protected async submit(): Promise<void> {
    if (!this.canSubmit()) return;
    const conversation = this.conversation();
    const id = conversation.id;
    const note = this.mode() === 'note';
    const pending = note ? null : this.attachment();
    const alone = pending !== null && goesAlone(pending.type);
    const body = alone ? '' : this.draft().trim();
    const requestId = pending?.requestId ?? this.requestId;
    const run = ++this.sendRun;
    this.sending.set(true);
    this.attachmentError.set(null);
    try {
      const message = note
        ? await firstValueFrom(this.inbox.addNote(id, body, requestId))
        : pending
          ? await this.sendAttachment(id, pending, body, requestId, run)
          : await firstValueFrom(this.inbox.send(id, { body, client_request_id: requestId }));
      // Cancelled, or another chat is open now: its draft and thread stay as they are.
      if (!message || run !== this.sendRun) return;
      if (!alone) this.resetDraft();
      if (pending) this.clearAttachment();
      this.sent.emit(message);
    } catch (error) {
      const text = sendErrorText(error, pending && !this.uploaded ? pending.file : null);
      this.toast.error(text);
      if (parseApiError(error).errorCode === 'CRM_WINDOW_CLOSED') {
        this.rejectedWindow.set(windowKey(conversation));
      } else if (pending && run === this.sendRun) {
        this.attachmentError.set(text);
      }
    } finally {
      if (run === this.sendRun) {
        this.sending.set(false);
        this.uploading.set(false);
      }
    }
  }

  /**
   * Uploads the file once and sends it with the text as its caption. Null when
   * the person cancels the upload.
   */
  private async sendAttachment(
    id: number,
    pending: PendingAttachment,
    body: string,
    requestId: string,
    run: number,
  ): Promise<CrmMessage | null> {
    let stored = this.uploaded;
    if (!stored) {
      this.uploading.set(true);
      stored = await firstValueFrom(
        this.inbox
          .uploadAttachment(id, pending.type, pending.file)
          .pipe(takeUntil(this.cancelledRun.pipe(filter((cancelled) => cancelled === run)))),
        { defaultValue: null },
      );
      if (!stored) return null;
      if (run === this.sendRun) {
        this.uploaded = stored;
        this.uploading.set(false);
      }
    }
    const { type, key, filename, mime } = stored;
    return firstValueFrom(
      this.inbox.send(id, {
        ...(body ? { body } : {}),
        attachments: [{ type, key, filename, mime }],
        client_request_id: requestId,
      }),
    );
  }

  protected async recordVoice(): Promise<void> {
    this.attachMenuOpen.set(false);
    const problem = await this.voice.start();
    if (problem) this.toast.error(problem);
  }

  /** Ends the recording and sends it; if it fails, it stays here to retry. */
  protected async sendVoice(): Promise<void> {
    if (this.finishingVoice() || !this.voice.longEnough()) return;
    const run = this.sendRun;
    const detail = this.voiceTime();
    this.finishingVoice.set(true);
    const file = await this.voice.finish();
    this.finishingVoice.set(false);
    // Another chat is open now: the note was not for it.
    if (run !== this.sendRun) return;
    if (!file) {
      this.toast.error('No se pudo guardar la grabación. Vuelve a grabarla.');
      return;
    }
    this.clearAttachment();
    this.attachment.set({
      type: 'audio',
      file,
      preview: null,
      icon: 'mic',
      title: 'Nota de voz',
      detail,
      requestId: newClientRequestId(),
    });
    await this.submit();
  }

  protected onFile(type: CrmAttachmentType, input: HTMLInputElement): void {
    const file = input.files?.[0];
    // Choosing the same file again must fire `change` too.
    input.value = '';
    if (!file) return;
    const problem = attachmentProblem(type, file);
    if (problem) {
      this.toast.error(problem);
      return;
    }
    this.clearAttachment();
    this.attachment.set({
      type,
      file,
      preview: ['image', 'video', 'sticker'].includes(type) ? URL.createObjectURL(file) : null,
      icon: ATTACHMENT_ICONS[type],
      title: file.name,
      detail: formatFileSize(file.size),
      ...(goesAlone(type) ? { requestId: newClientRequestId() } : {}),
    });
    this.textarea()?.nativeElement.focus();
  }

  /** This browser cannot play it: the icon takes its place. The API decides if it goes. */
  protected dropPreview(pending: PendingAttachment): void {
    if (!pending.preview || this.attachment() !== pending) return;
    URL.revokeObjectURL(pending.preview);
    this.attachment.set({ ...pending, preview: null });
  }

  /** The X: also stops an upload in progress. The text stays. */
  protected removeAttachment(): void {
    if (this.uploading()) {
      this.cancelledRun.next(this.sendRun++);
      this.uploading.set(false);
      this.sending.set(false);
    }
    this.clearAttachment();
  }

  protected clearAttachment(): void {
    const preview = this.attachment()?.preview;
    if (preview) URL.revokeObjectURL(preview);
    this.attachment.set(null);
    this.attachmentError.set(null);
    this.uploaded = null;
    // Another content is another send.
    this.requestId = newClientRequestId();
  }

  protected closeAttachMenu(event: Event): void {
    if (!(event.target as Element | null)?.closest?.('[data-attach-menu]')) {
      this.attachMenuOpen.set(false);
    }
  }

  protected async sendTemplate(template: CrmTemplateInput): Promise<void> {
    if (this.sending()) return;
    const id = this.conversation().id;
    const payload = JSON.stringify(template);
    if (payload !== this.templatePayload) {
      this.templatePayload = payload;
      this.templateRequestId = newClientRequestId();
    }
    this.sending.set(true);
    try {
      const message = await firstValueFrom(
        this.inbox.send(id, {
          template,
          client_request_id: this.templateRequestId,
        }),
      );
      this.templateRequestId = newClientRequestId();
      this.templateOpen.set(false);
      this.sent.emit(message);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.sending.set(false);
    }
  }

  /** Inserts the reply with the data of this conversation in place of `/token`. */
  protected async pickQuickReply(reply: CrmQuickReply): Promise<void> {
    const token = this.slash();
    if (!token) return;
    const conversationId = this.conversation().id;
    try {
      const rendered = await firstValueFrom(
        this.quickRepliesApi.render(reply.id, conversationId),
      );
      // The conversation changed while rendering: drop it.
      if (this.conversation().id !== conversationId) return;
      const current = slashToken(this.draft()) ?? token;
      this.onDraft(insertQuickReply(this.draft(), current, rendered.body));
      this.suggestionsDismissed.set(true);
      this.textarea()?.nativeElement.focus();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  /** Arrows move, Enter or Tab pick, Escape closes. True when the key was the list's. */
  private handleSuggestionKey(event: KeyboardEvent): boolean {
    if (event.key === 'Escape') {
      event.preventDefault();
      this.suggestionsDismissed.set(true);
      return true;
    }
    const list = this.suggestions();
    if (!list.length) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      this.activeSuggestion.set(
        (this.activeSuggestion() + step + list.length) % list.length,
      );
      return true;
    }
    if ((event.key === 'Enter' && !event.ctrlKey && !event.metaKey) || event.key === 'Tab') {
      event.preventDefault();
      const reply = list[Math.min(this.activeSuggestion(), list.length - 1)];
      void this.pickQuickReply(reply);
      return true;
    }
    return false;
  }

  private async loadQuickReplies(): Promise<void> {
    if (this.quickRepliesLoading()) return;
    this.quickRepliesLoading.set(true);
    const version = this.quickRepliesApi.version();
    try {
      const replies = await firstValueFrom(this.quickRepliesApi.list(true));
      // Changed while loading: leave it empty so the next «/» loads again.
      this.quickReplies.set(version === this.quickRepliesApi.version() ? replies : null);
    } catch (error) {
      this.quickReplies.set([]);
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.quickRepliesLoading.set(false);
    }
  }

  private resetDraft(): void {
    this.draft.set('');
    this.requestId = newClientRequestId();
  }
}
