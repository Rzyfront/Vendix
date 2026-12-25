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
import type { WorkflowDefinitionV1 } from '../../../../../../shared/workflows/contract/workflow-contract';
import { WorkflowAiPlanService } from '../../services/workflow-ai-plan.service';
import { VexFlowDesignService, VexFlowStreamChunk } from '../../services/vex-flow-design.service';

export interface VexFlowChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  /** Cambios que Vex aplicó al borrador en este turno. */
  changes: string[];
  streaming?: boolean;
  error?: boolean;
}

const SUGGESTIONS: readonly string[] = [
  'Agrega un paso de IA que clasifique cada caso antes de asignarlo',
  'Crea una aprobación del gerente cuando el monto supere 1.000.000',
  'Transcribe el audio que suba el cliente y resume la solicitud',
];

const PLAN_ERROR = 'PLAN_MODULE_NOT_INCLUDED';

/**
 * QUI-1094 — chat «Diseñar con Vex» del editor de flujos. Cada cambio que Vex
 * aplica (validado por el mismo validador del editor) llega como `flow_draft`
 * y se emite en `draftChanged` para que el lienzo lo pinte al instante. Nada
 * se publica desde aquí.
 */
@Component({
  selector: 'app-vex-flow-chat-panel',
  standalone: true,
  imports: [IconComponent, ButtonComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(keydown.escape)': 'onEscape($event)' },
  template: `
    <aside
      class="flex h-full min-h-[28rem] flex-col rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)]"
      role="region"
      aria-label="Diseñar con Vex"
      data-testid="vex-flow-chat-panel"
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
          @if (canDiscard()) {
            <button
              type="button"
              class="inline-flex items-center gap-1 rounded-md border border-[var(--color-border)] px-2 py-1 text-[11px] font-medium text-[var(--color-text-secondary)] hover:bg-[var(--color-background)] hover:text-[var(--color-text-primary)]"
              [disabled]="streaming()"
              (click)="undo()"
              title="Deshacer el último cambio de Vex"
              data-testid="vex-flow-undo"
            >
              <app-icon name="rotate-ccw" [size]="12" />
              Deshacer
            </button>
          }
          <button
            type="button"
            class="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--color-text-secondary)] hover:bg-[var(--color-background)] hover:text-[var(--color-text-primary)]"
            aria-label="Cerrar Diseñar con Vex"
            (click)="close.emit()"
            data-testid="vex-flow-close"
          >
            <app-icon name="x" [size]="15" />
          </button>
        </div>
      </header>

      <div #messagesContainer class="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3" data-testid="vex-flow-messages">
        @if (messages().length === 0) {
          <div class="space-y-3 py-2" data-testid="vex-flow-empty">
            <div class="vx-ai-surface rounded-xl p-3">
              <p class="text-xs font-semibold text-[var(--color-text-primary)]">Cuéntale a Vex qué debe hacer tu flujo</p>
              <p class="mt-1 text-xs text-[var(--color-text-secondary)]">
                Vex crea, conecta y configura las etapas (también los pasos de IA) y verás cada cambio en el lienzo.
                Todo queda en el borrador: publicar sigue siendo tu decisión.
              </p>
            </div>
            <div class="space-y-1.5">
              <p class="text-[11px] font-medium text-[var(--color-text-secondary)]">Ideas para empezar</p>
              @for (suggestion of suggestions; track suggestion) {
                <button
                  type="button"
                  class="block w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-background)] px-3 py-2 text-left text-xs text-[var(--color-text-primary)] transition-colors hover:border-[var(--color-primary)]"
                  (click)="sendPrompt(suggestion)"
                  data-testid="vex-flow-suggestion"
                >
                  {{ suggestion }}
                </button>
              }
            </div>
          </div>
        } @else {
          @for (msg of messages(); track msg.id) {
            <div class="flex flex-col gap-1.5" [class.items-end]="msg.role === 'user'" [class.items-start]="msg.role === 'assistant'" [attr.data-testid]="'vex-flow-msg-' + msg.role">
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
              @if (msg.changes.length) {
                <ul class="w-full space-y-1 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-2.5 text-xs" data-testid="vex-flow-changes">
                  @for (change of msg.changes; track $index) {
                    <li class="flex items-start gap-1.5 text-[var(--color-text-primary)]">
                      <app-icon name="check" [size]="12" class="mt-0.5 shrink-0 text-[var(--color-success,#16a34a)]" />
                      <span>{{ change }}</span>
                    </li>
                  }
                </ul>
              }
            </div>
          }
        }
      </div>

      @if (errorMessage(); as error) {
        <div class="mx-3 mb-2 flex items-center gap-1.5 rounded-lg border border-[var(--color-error,#dc2626)] bg-[var(--color-background)] px-2.5 py-2 text-xs text-[var(--color-error,#dc2626)]" role="alert" data-testid="vex-flow-error">
          <app-icon name="alert-circle" [size]="14" />
          <span class="min-w-0 flex-1">{{ error }}</span>
        </div>
      }

      @if (streaming()) {
        <div class="mx-3 mb-2 flex items-center justify-between gap-2 text-[11px] text-[var(--color-text-secondary)]">
          <span>{{ activeStepLabel() || 'Vex está trabajando…' }}</span>
          <button type="button" class="font-semibold underline" (click)="stop()" data-testid="vex-flow-stop">Detener</button>
        </div>
      }

      <form class="border-t border-[var(--color-border)] p-2.5" (submit)="onSubmit($event)">
        <div class="flex items-end gap-2">
          <textarea
            #promptInput
            rows="2"
            class="min-h-[2.5rem] flex-1 resize-none rounded-lg border border-[var(--color-border)] bg-[var(--color-background)] px-2.5 py-2 text-xs text-[var(--color-text-primary)] focus:border-[var(--color-primary)] focus:outline-none"
            placeholder="Ej.: agrega un paso de IA que resuma la solicitud"
            aria-label="Mensaje para Vex"
            [value]="promptText()"
            [disabled]="streaming()"
            (input)="promptText.set($any($event.target).value)"
            (keydown)="onTextareaKeydown($event)"
            data-testid="vex-flow-input"
          ></textarea>
          <app-button
            type="submit"
            variant="ai"
            size="sm"
            [disabled]="streaming() || !promptText().trim()"
            [loading]="streaming()"
            aria-label="Enviar a Vex"
            data-testid="vex-flow-send"
          >
            @if (!streaming()) {
              <app-icon name="send" [size]="14" slot="icon"></app-icon>
            }
          </app-button>
        </div>
      </form>
    </aside>
  `,
})
export class VexFlowChatPanelComponent {
  private readonly service = inject(VexFlowDesignService);
  private readonly aiPlan = inject(WorkflowAiPlanService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly vexPresence = inject(VexPanelPresenceService);

  readonly definitionId = input.required<number>();
  readonly draft = input<WorkflowDefinitionV1 | null>(null);

  readonly close = output<void>();
  /** A validated definition Vex applied (or undid): the editor shows and saves it as draft. */
  readonly draftChanged = output<WorkflowDefinitionV1>();

  private readonly promptInput = viewChild<ElementRef<HTMLTextAreaElement>>('promptInput');
  private readonly messagesContainer = viewChild<ElementRef<HTMLElement>>('messagesContainer');

  readonly suggestions = SUGGESTIONS;
  readonly messages = signal<VexFlowChatMessage[]>([]);
  readonly promptText = signal('');
  readonly streaming = signal(false);
  readonly activeStepLabel = signal<string | null>(null);
  readonly errorMessage = signal<string | null>(null);
  readonly liveStatus = signal('');
  readonly conversationId = signal<number | null>(null);
  readonly canDiscard = signal(false);

  private activeSub: Subscription | null = null;
  private seq = 0;

  constructor() {
    queueMicrotask(() => this.promptInput()?.nativeElement.focus());
    effect(() => {
      this.messages();
      queueMicrotask(() => {
        const container = this.messagesContainer()?.nativeElement;
        if (container) container.scrollTop = container.scrollHeight;
      });
    });
    this.destroyRef.onDestroy(() => this.cancel());
    // The editor mounts this panel only while it is open: hide the floating Vex button meanwhile.
    this.destroyRef.onDestroy(this.vexPresence.register());
  }

  onEscape(event: Event): void {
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

  /** Sends one request to Vex: handshake + SSE of the flow editor. */
  sendPrompt(rawText: string): void {
    const content = rawText.trim();
    if (!content || this.streaming()) return;
    if (!this.aiPlan.allowVexDesign()) return;

    this.cancel();
    this.errorMessage.set(null);
    this.promptText.set('');
    this.streaming.set(true);
    this.activeStepLabel.set('Conectando con Vex…');
    this.liveStatus.set('Vex está trabajando en el borrador del flujo.');

    const assistantId = this.nextId('assistant');
    this.messages.update((list) => [
      ...list,
      { id: this.nextId('user'), role: 'user', content, changes: [] },
      { id: assistantId, role: 'assistant', content: '', changes: [], streaming: true },
    ]);

    const definitionId = this.definitionId();
    this.activeSub = this.service
      .createStreamIntent(definitionId, {
        content,
        draft: this.draft(),
        conversationId: this.conversationId(),
      })
      .pipe(
        switchMap((intent) => {
          this.conversationId.set(intent.conversation_id);
          this.canDiscard.set(intent.can_discard);
          this.activeStepLabel.set('Vex está leyendo tu flujo…');
          return this.service.stream(definitionId, intent.conversation_id, intent.stream_id);
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (chunk) => this.onChunk(assistantId, chunk),
        error: (err) => {
          const parsed = parseApiError(err);
          if (parsed.errorCode === PLAN_ERROR) this.aiPlan.openVexDesignPaywall();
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

  /** Undoes Vex's last change and shows the previous definition on the canvas. */
  undo(): void {
    const conversationId = this.conversationId();
    if (conversationId === null || this.streaming()) return;
    this.service
      .discardLast(this.definitionId(), conversationId, this.draft())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.canDiscard.set(result.can_discard);
          // Manual edits after Vex's last change are kept as they are on screen.
          if (!result.kept_editor_draft) this.draftChanged.emit(result.definition);
          this.liveStatus.set(result.summary ?? 'Cambio deshecho.');
        },
        error: (err) => this.errorMessage.set(parseApiError(err).userMessage || 'No se pudo deshacer.'),
      });
  }

  private onChunk(assistantId: string, chunk: VexFlowStreamChunk): void {
    switch (chunk.type) {
      case 'tool_call':
        this.activeStepLabel.set(this.labelForTool(chunk.tool?.name));
        return;
      case 'flow_draft':
        if (chunk.definition && chunk.definition_id === this.definitionId()) {
          this.draftChanged.emit(chunk.definition);
          this.canDiscard.set(!!chunk.can_discard);
          const summary = chunk.summary ?? 'Flujo actualizado';
          this.update(assistantId, (m) => ({ ...m, changes: [...m.changes, summary] }));
          this.liveStatus.set(`Cambio en el lienzo: ${summary}`);
        }
        return;
      case 'text':
        if (chunk.content) this.update(assistantId, (m) => ({ ...m, content: m.content + chunk.content }));
        return;
      case 'error':
        if (chunk.code === PLAN_ERROR) this.aiPlan.openVexDesignPaywall();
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
      content: m.content || (m.changes.length ? 'Listo. Revisa el lienzo.' : 'No hice cambios en el flujo.'),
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

  private update(id: string, change: (m: VexFlowChatMessage) => VexFlowChatMessage): void {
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
      case 'vex_flow_read':
        return 'Leyendo el flujo…';
      case 'vex_flow_apply':
        return 'Aplicando el cambio en el lienzo…';
      case 'vex_flow_discard':
        return 'Deshaciendo el último cambio…';
      default:
        return 'Vex está trabajando…';
    }
  }
}
