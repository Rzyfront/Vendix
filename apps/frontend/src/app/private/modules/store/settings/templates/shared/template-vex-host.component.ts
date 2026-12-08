import { ChangeDetectionStrategy, Component, computed, input, output, viewChild } from '@angular/core';
import {
  VexDesignChatPanelComponent,
  type VexDesignApplyEvent,
  type VexDesignChatCopy,
  type VexDesignDiscardEvent,
  type VexDesignPreviewEvent,
} from '../../../apps/page-builder/vex-design-chat-panel.component';
import type {
  VexDesignChatTransport,
  VexDesignDocument,
} from '../../../apps/services/vex-design-chat.service';
import type { TemplateVexSession } from './template-vex-session';

/**
 * QUI-1199 (S9, r2 H14) · «Diseñar con Vex» in the side column of a template
 * editor, the same for print, email and WhatsApp:
 *
 * - the chat panel exists once the session is mounted, and stays alive while
 *   hidden (another side panel, or the Vista previa tab on a phone), so the
 *   conversation is not lost;
 * - it works on the session draft (the document before a proposal on screen);
 * - a new `kind` (another format, a new template that got its id…) mounts a
 *   fresh panel, so a conversation never carries over to another template.
 *
 * The editor keeps its own decisions (what Aplicar saves, what Descartar
 * restores) through the outputs; the proposal bar over the preview drives the
 * same panel through `applyPendingProposal` / `discardPendingProposal`.
 */
@Component({
  selector: 'app-template-vex-host',
  standalone: true,
  imports: [VexDesignChatPanelComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (session().mounted() && kind(); as currentKind) {
      @if (session().draft(); as draft) {
        <!-- Keyed on the conversation: another template mounts a new panel and conversation. -->
        @for (key of [threadKey() ?? currentKind]; track key) {
          <div class="h-[32rem] lg:h-[calc(100vh-14rem)]" [class.hidden]="!open()" data-testid="template-vex-host">
            <app-vex-design-chat-panel
              [kind]="currentKind"
              [draft]="draft"
              [open]="open()"
              [transport]="transport()"
              [copy]="copy()"
              [allowPhotos]="false"
              (close)="close.emit()"
              (previewDraft)="previewDraft.emit($event)"
              (applyDraft)="applyDraft.emit($event)"
              (discardDraft)="discardDraft.emit($event)"
            />
          </div>
        }
      }
    }
  `,
})
export class TemplateVexHostComponent<T extends VexDesignDocument> {
  readonly session = input.required<TemplateVexSession<T>>();
  /** Kind the transport sends to the API (the format type in print); null = no panel. */
  readonly kind = input<string | null>(null);
  /**
   * Conversation of the template being edited when the API kind does not tell
   * templates apart (two print templates of one format, r6 H12); defaults to
   * the kind.
   */
  readonly threadKey = input<string | null>(null);
  /** The Vex side panel is the visible one. */
  readonly open = input(false);
  readonly transport = input.required<VexDesignChatTransport>();
  readonly copy = input.required<VexDesignChatCopy>();

  readonly close = output<void>();
  readonly previewDraft = output<VexDesignPreviewEvent<T> | null>();
  readonly applyDraft = output<VexDesignApplyEvent<T>>();
  readonly discardDraft = output<VexDesignDiscardEvent<T>>();

  private readonly panel = viewChild<VexDesignChatPanelComponent<T>>(VexDesignChatPanelComponent);

  /** Vex is still answering: the proposal on screen can still change. */
  readonly streaming = computed(() => this.panel()?.streaming() ?? false);

  applyPendingProposal(): void {
    this.panel()?.applyPendingProposal();
  }

  discardPendingProposal(): void {
    this.panel()?.discardPendingProposal();
  }
}
