import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription } from 'rxjs';
import { switchMap } from 'rxjs/operators';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { VexPanelPresenceService } from '../../../../../../shared/components/vex-floating-avatar/vex-panel-presence.service';
import {
  EmailDraft,
  EmailTemplateKey,
  VexEmailDesignService,
  VexEmailStreamChunk,
} from './vex-email-design.service';

export interface VexEmailChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  streaming?: boolean;
  error?: boolean;
}

/** Cambio que Vex propone: el diseñador lo carga solo cuando la persona lo aprueba. */
export interface VexEmailProposal extends EmailDraft {
  summary: string;
}

const SUGGESTIONS: readonly string[] = [
  'Haz una promo de Navidad con mi logo y un botón a la tienda',
  'Agrega un bloque de redes sociales',
  'Inserta el nombre del cliente en el saludo',
  'Cambia los colores a los de mi marca',
];

/**
 * QUI-1131 — chat «Diseñar con Vex» del diseñador de plantillas de correo.
 * Cada cambio que Vex valida llega como `design_draft` y se muestra como una
 * propuesta con «Aplicar» y «Descartar»: nada cambia en el diseñador hasta que
 * la persona aprueba. Nada se guarda ni se envía desde aquí.
 */
@Component({
  selector: 'app-vex-email-chat-panel',
  standalone: true,
  imports: [IconComponent, ButtonComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(keydown.escape)': 'onEscape($event)' },
  template: `
    @if (open()) {
      <aside
        class="flex h-full min-h-[28rem] flex-col rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)]"
        role="region"
        aria-label="Diseñar con Vex"
        data-testid="vex-email-chat-panel"
      >
        <div class="sr-only" role="status" aria-live="polite" aria-atomic="true">{{ liveStatus() }}</div>

        <header class="flex items-center justify-between gap-2 border-b border-[var(--color-border)] px-3 py-2.5">
          <div class="flex min-w-0 items-center gap-2">
            <span class="vx-ai-badge-soft inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold">
              <app-icon name="sparkles" [size]="12" />
              Vex
            </span>
            <h2 class="truncate text-sm font-semibold text-[var(--color-text-primary)]">Diseñar con Vex</h2>
          </div>
          <div class="flex items-center gap-1">
            @if (messages().length > 0) {
              <button
                type="button"
                class="inline-flex items-center gap-1 rounded-md border border-[var(--color-border)] px-2 py-1 text-[11px] font-medium text-[var(--color-text-secondary)] hover:bg-[var(--color-background)] hover:text-[var(--color-text-primary)]"
                [disabled]="streaming()"
                (click)="resetConversation()"
                title="Empezar una conversación nueva"
                data-testid="vex-email-reset"
              >
                <app-icon name="plus" [size]="12" />
                Nueva conversación
              </button>
            }
            <button
              type="button"
              class="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--color-text-secondary)] hover:bg-[var(--color-background)] hover:text-[var(--color-text-primary)]"
              aria-label="Cerrar Diseñar con Vex"
              (click)="close.emit()"
              data-testid="vex-email-close"
            >
              <app-icon name="x" [size]="15" />
            </button>
          </div>
        </header>

        <div #messagesContainer class="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3" data-testid="vex-email-messages">
          @if (messages().length === 0) {
            <div class="space-y-3 py-2" data-testid="vex-email-empty">
              <div class="vx-ai-surface rounded-xl p-3">
                <p class="text-xs font-semibold text-[var(--color-text-primary)]">Cuéntale a Vex cómo debe verse tu correo</p>
                <p class="mt-1 text-xs text-[var(--color-text-secondary)]">
                  Vex crea o modifica la plantilla, inserta variables y bloques. Antes de cambiar el diseñador verás
                  la propuesta y decides si la aplicas.
                </p>
              </div>
              <div class="space-y-1.5">
                <p class="text-[11px] font-medium text-[var(--color-text-secondary)]">Ideas para empezar</p>
                @for (suggestion of suggestions; track suggestion) {
                  <button
                    type="button"
                    class="block w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-background)] px-3 py-2 text-left text-xs text-[var(--color-text-primary)] transition-colors hover:border-[var(--color-primary)]"
                    (click)="sendPrompt(suggestion)"
                    data-testid="vex-email-suggestion"
                  >
                    {{ suggestion }}
                  </button>
                }
              </div>
            </div>
          } @else {
            @for (msg of messages(); track msg.id) {
              <div class="flex flex-col gap-1.5" [class.items-end]="msg.role === 'user'" [class.items-start]="msg.role === 'assistant'" [attr.data-testid]="'vex-email-msg-' + msg.role">
                <div
                  class="max-w-[92%] rounded-xl px-3 py-2 text-xs leading-relaxed"
                  [class]="msg.role === 'user'
                    ? 'bg-[var(--color-primary)] text-[var(--color-text-on-primary,#fff)]'
                    : msg.error
                      ? 'border border-[var(--color-error,#dc2626)] bg-[var(--color-background)] text-[var(--color-error,#dc2626)]'
                      : 'border border-[var(--color-border)] bg-[var(--color-background)] text-[var(--color-text-primary)]'"
                >
                  @if (msg.streaming && !msg.content) {
                    <span class="inline-flex items-center gap-2 text-[var(--color-text-secondary)]">
                      <span class="vx-ai-dot-pulse inline-block h-2 w-2 rounded-full" aria-hidden="true"></span>
                      {{ activeStepLabel() || 'Vex está trabajando…' }}
                    </span>
                  } @else {
                    <p class="whitespace-pre-wrap break-words">{{ msg.content }}</p>
                  }
                </div>
              </div>
            }
          }

          @if (proposal(); as p) {
            <div class="vx-ai-surface space-y-2 rounded-xl p-3" role="group" aria-label="Propuesta de Vex" data-testid="vex-email-proposal">
              <div class="flex items-center gap-1.5">
                <app-icon name="sparkles" [size]="14" />
                <p class="text-xs font-semibold text-[var(--color-text-primary)]">Vex propone un cambio</p>
              </div>
              <p class="text-xs text-[var(--color-text-secondary)]" data-testid="vex-email-proposal-summary">{{ p.summary }}</p>
              <div class="flex flex-wrap items-center gap-2">
                <app-button variant="ai" size="sm" (clicked)="applyProposal()" data-testid="vex-email-apply">
                  <app-icon name="check" [size]="14" slot="icon" />
                  Aplicar
                </app-button>
                <app-button variant="outline" size="sm" (clicked)="discardProposal()" data-testid="vex-email-discard">
                  Descartar
                </app-button>
              </div>
            </div>
          }
        </div>

        @if (errorMessage(); as error) {
          <div class="mx-3 mb-2 flex items-center gap-1.5 rounded-lg border border-[var(--color-error,#dc2626)] bg-[var(--color-background)] px-2.5 py-2 text-xs text-[var(--color-error,#dc2626)]" role="alert" data-testid="vex-email-error">
            <app-icon name="alert-circle" [size]="14" />
            <span class="min-w-0 flex-1">{{ error }}</span>
          </div>
        }

        @if (streaming()) {
          <div class="mx-3 mb-2 flex items-center justify-between gap-2 text-[11px] text-[var(--color-text-secondary)]">
            <span>{{ activeStepLabel() || 'Vex está trabajando…' }}</span>
            <button type="button" class="font-semibold underline" (click)="stop()" data-testid="vex-email-stop">Detener</button>
          </div>
        }

        <form class="border-t border-[var(--color-border)] p-2.5" (submit)="onSubmit($event)">
          <div class="flex items-end gap-2">
            <textarea
              #promptInput
              rows="2"
              class="min-h-[2.5rem] flex-1 resize-none rounded-lg border border-[var(--color-border)] bg-[var(--color-background)] px-2.5 py-2 text-xs text-[var(--color-text-primary)] focus:border-[var(--color-primary)] focus:outline-none"
              placeholder="Ej.: agrega un botón a mi tienda"
              aria-label="Mensaje para Vex"
              [value]="promptText()"
              [disabled]="streaming()"
              (input)="promptText.set($any($event.target).value)"
              (keydown)="onTextareaKeydown($event)"
              data-testid="vex-email-input"
            ></textarea>
            <app-button
              type="submit"
              variant="ai"
              size="sm"
              [disabled]="streaming() || !promptText().trim()"
              [loading]="streaming()"
              aria-label="Enviar a Vex"
              data-testid="vex-email-send"
            >
              <app-icon name="send" [size]="14" />
            </app-button>
          </div>
        </form>
      </aside>
    }
  `,
})
export class VexEmailChatPanelComponent {
  private readonly service = inject(VexEmailDesignService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly vexPresence = inject(VexPanelPresenceService);

  /** `'new'` o `null` mientras la plantilla no se haya guardado. */
  readonly templateId = input<number | 'new' | null>(null);
  readonly draft = input.required<EmailDraft>();
  readonly open = input(false);

  /** La persona aprobó la propuesta: el diseñador la carga. */
  readonly applyDraft = output<VexEmailProposal>();
  /** La persona la descartó: el diseñador sigue con el borrador previo. */
  readonly discardDraft = output<EmailDraft>();
  readonly close = output<void>();

  private readonly promptInput = viewChild<ElementRef<HTMLTextAreaElement>>('promptInput');
  private readonly messagesContainer = viewChild<ElementRef<HTMLElement>>('messagesContainer');

  readonly suggestions = SUGGESTIONS;
  readonly messages = signal<VexEmailChatMessage[]>([]);
  readonly promptText = signal('');
  readonly streaming = signal(false);
  readonly activeStepLabel = signal<string | null>(null);
  readonly errorMessage = signal<string | null>(null);
  readonly liveStatus = signal('');
  readonly conversationId = signal<number | null>(null);
  readonly proposal = signal<VexEmailProposal | null>(null);

  /** Borrador del diseñador cuando empezó el turno: al que se vuelve si se descarta. */
  private baseDraft: EmailDraft | null = null;
  private activeSub: Subscription | null = null;
  private seq = 0;

  constructor() {
    effect((onCleanup) => {
      // Oculta el botón flotante de Vex solo mientras el panel está abierto.
      if (!this.open()) return;
      onCleanup(this.vexPresence.register());
      queueMicrotask(() => this.promptInput()?.nativeElement.focus());
    });
    effect(() => {
      this.messages();
      this.proposal();
      queueMicrotask(() => {
        const container = this.messagesContainer()?.nativeElement;
        if (container) container.scrollTop = container.scrollHeight;
      });
    });
    this.destroyRef.onDestroy(() => this.cancel());
  }

  onEscape(event: Event): void {
    if (!this.open()) return;
    event.stopPropagation();
    this.close.emit();
  }

  onTextareaKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      this.sendPrompt(this.promptText());
    }
  }

  onSubmit(event: Event): void {
    event.preventDefault();
    this.sendPrompt(this.promptText());
  }

  /** Un pedido a Vex: handshake + SSE del diseñador de correos. */
  sendPrompt(rawText: string): void {
    const content = rawText.trim();
    if (!content || this.streaming()) return;

    this.cancel();
    this.errorMessage.set(null);
    this.promptText.set('');
    // Una propuesta sin resolver se deja atrás: el turno parte del diseñador.
    this.proposal.set(null);
    this.streaming.set(true);
    this.activeStepLabel.set('Conectando con Vex…');
    this.liveStatus.set('Vex está trabajando en la plantilla.');

    const assistantId = this.nextId('assistant');
    this.messages.update((list) => [
      ...list,
      { id: this.nextId('user'), role: 'user', content },
      { id: assistantId, role: 'assistant', content: '', streaming: true },
    ]);

    const templateId = this.key();
    const draft = this.draft();
    this.baseDraft = { subject: draft.subject, mjml: draft.mjml };
    this.activeSub = this.service
      .createStreamIntent(templateId, {
        content,
        draft: this.baseDraft,
        conversationId: this.conversationId(),
      })
      .pipe(
        switchMap((intent) => {
          this.conversationId.set(intent.conversation_id);
          this.activeStepLabel.set('Vex está leyendo tu plantilla…');
          return this.service.stream(templateId, intent.conversation_id, intent.stream_id);
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (chunk) => this.onChunk(assistantId, chunk),
        error: (err) => {
          const parsed = parseApiError(err);
          this.fail(
            assistantId,
            parsed.userMessage || (err instanceof Error ? err.message : null) || 'No se pudo comunicar con Vex.',
          );
        },
        complete: () => {
          if (this.streaming()) this.finish(assistantId);
        },
      });
  }

  stop(): void {
    if (!this.streaming()) return;
    this.cancel();
    this.streaming.set(false);
    this.activeStepLabel.set(null);
    this.messages.update((list) =>
      list.map((m) => (m.streaming ? { ...m, streaming: false, content: m.content || 'Detenido.' } : m)),
    );
    this.liveStatus.set('Detenido.');
  }

  /** La persona aprueba: el diseñador carga la propuesta. */
  applyProposal(): void {
    const proposal = this.proposal();
    if (!proposal) return;
    this.proposal.set(null);
    this.applyDraft.emit(proposal);
    this.liveStatus.set('Propuesta aplicada al diseñador.');
  }

  /** La persona descarta: el diseñador no cambia y la sesión de Vex vuelve al borrador previo. */
  discardProposal(): void {
    if (!this.proposal()) return;
    const previous = this.baseDraft ?? this.draft();
    this.proposal.set(null);
    this.discardDraft.emit({ subject: previous.subject, mjml: previous.mjml });
    this.liveStatus.set('Propuesta descartada.');
    const conversationId = this.conversationId();
    if (conversationId === null) return;
    this.service
      .discard(this.key(), conversationId, previous)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        error: (err) => this.errorMessage.set(parseApiError(err).userMessage || 'No se pudo descartar el cambio.'),
      });
  }

  /** «Nueva conversación»: borra el hilo y el borrador de la sesión de Vex. */
  resetConversation(): void {
    if (this.streaming()) return;
    const conversationId = this.conversationId();
    this.cancel();
    this.messages.set([]);
    this.proposal.set(null);
    this.errorMessage.set(null);
    this.conversationId.set(null);
    this.baseDraft = null;
    if (conversationId === null) return;
    this.service
      .reset(this.key(), conversationId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ error: () => undefined });
  }

  private key(): EmailTemplateKey {
    return this.templateId() ?? 'new';
  }

  private onChunk(assistantId: string, chunk: VexEmailStreamChunk): void {
    switch (chunk.type) {
      case 'tool_call':
        this.activeStepLabel.set(this.labelForTool(chunk.tool?.name));
        return;
      case 'design_draft':
        if (typeof chunk.mjml === 'string') {
          const summary = chunk.summary ?? 'Plantilla actualizada';
          this.proposal.set({ subject: chunk.subject ?? this.baseDraft?.subject ?? '', mjml: chunk.mjml, summary });
          this.liveStatus.set(`Vex propone un cambio: ${summary}`);
        }
        return;
      case 'text':
        if (chunk.content) this.update(assistantId, (m) => ({ ...m, content: m.content + chunk.content }));
        return;
      case 'error':
        this.fail(assistantId, chunk.error || 'Vex no pudo completar el cambio.');
        return;
      case 'done':
        this.finish(assistantId);
        return;
    }
  }

  private finish(assistantId: string): void {
    this.streaming.set(false);
    this.activeStepLabel.set(null);
    this.update(assistantId, (m) => ({
      ...m,
      streaming: false,
      content:
        m.content || (this.proposal() ? 'Listo. Revisa la propuesta.' : 'No hice cambios en la plantilla.'),
    }));
    this.liveStatus.set('Vex terminó.');
  }

  private fail(assistantId: string, message: string): void {
    this.streaming.set(false);
    this.activeStepLabel.set(null);
    this.errorMessage.set(message);
    this.update(assistantId, (m) => ({ ...m, streaming: false, error: true, content: m.content || message }));
    this.liveStatus.set(`Error: ${message}`);
  }

  private update(id: string, change: (m: VexEmailChatMessage) => VexEmailChatMessage): void {
    this.messages.update((list) => list.map((m) => (m.id === id ? change(m) : m)));
  }

  private cancel(): void {
    this.activeSub?.unsubscribe();
    this.activeSub = null;
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}-${this.seq}`;
  }

  private labelForTool(name?: string): string {
    switch (name) {
      case 'vex_email_read':
        return 'Leyendo la plantilla…';
      case 'vex_email_apply':
        return 'Preparando la propuesta…';
      case 'vex_email_discard':
        return 'Deshaciendo el último cambio…';
      default:
        return 'Vex está trabajando…';
    }
  }
}
