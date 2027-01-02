import {
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  viewChild,
} from '@angular/core';
import { BadgeComponent, IconComponent } from '../../../../../../../shared/components';
import { adLabel, safeAdUrl } from '../../shared/crm.utils';
import { CrmConversation } from '../crm-inbox.interface';
import {
  CHANNEL_META,
  CONVERSATION_STATUS_META,
  contactLabel,
  personName,
  timeLabel,
} from '../crm-inbox.utils';
import { AgentStatusChipComponent } from './agent-status-chip.component';

/**
 * The single «Ver más» badge of the thread header: it unfolds the data of the
 * conversation (status, AI, channel, contact, assignee, window and ad).
 * It is a disclosure with text, not a menu of actions, so it does not use
 * `app-dropdown` (role="menu"). Closes with a click outside, Escape, when the
 * focus leaves it and when another chat opens.
 */
@Component({
  selector: 'app-crm-conversation-info',
  standalone: true,
  imports: [BadgeComponent, IconComponent, AgentStatusChipComponent],
  host: { '(focusout)': 'onFocusOut($event)' },
  template: `
    @let c = conversation();
    <button
      #trigger
      type="button"
      class="crm-info__trigger relative inline-flex h-6 items-center gap-1 rounded-full border border-border bg-surface px-2 text-xs font-semibold text-text-secondary transition-colors hover:bg-primary/5 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      aria-label="Ver más datos de la conversación"
      aria-controls="crm-conversation-info"
      [attr.aria-expanded]="open()"
      data-testid="thread-info"
      (click)="open.set(!open())"
    >
      <app-icon name="info" [size]="12" aria-hidden="true"></app-icon>
      <span>Ver más</span>
      <span
        class="inline-flex transition-transform"
        [class.rotate-180]="open()"
        aria-hidden="true"
      >
        <app-icon name="chevron-down" [size]="12"></app-icon>
      </span>
    </button>

    @if (open()) {
      <div
        id="crm-conversation-info"
        role="group"
        aria-label="Datos de la conversación"
        class="crm-info__panel absolute top-full z-10 mt-1 max-h-80 overflow-y-auto rounded-2xl border border-border bg-surface p-3 text-xs text-text-primary shadow-md"
        data-testid="thread-info-panel"
      >
        <dl class="crm-info__list" data-testid="thread-status">
          <div>
            <dt>Estado</dt>
            <dd>
              <app-badge [variant]="statusMeta().variant" size="xsm">{{
                statusMeta().label
              }}</app-badge>
            </dd>
          </div>
          @if (showAgent()) {
            <div>
              <dt>Atención de IA</dt>
              <dd>
                <app-crm-agent-status-chip [state]="c.agent_state"></app-crm-agent-status-chip>
              </dd>
            </div>
            @if (replies(); as value) {
              <div data-testid="agent-replies">
                <dt>Respuestas de IA</dt>
                <dd>{{ value }}</dd>
              </div>
            }
          }
        </dl>
        <dl
          class="crm-info__list mt-2 border-t border-border pt-2"
          data-testid="thread-meta"
        >
          <div>
            <dt>Canal</dt>
            <dd>{{ channel().label }}</dd>
          </div>
          <div>
            <dt>{{ contactTerm() }}</dt>
            <dd>{{ contact() }}</dd>
          </div>
          <div>
            <dt>Asignada a</dt>
            <dd>{{ assignee() || 'Sin asignar' }}</dd>
          </div>
          @if (c.channel === 'whatsapp') {
            <div>
              <dt>Ventana de 24 h</dt>
              <dd [class.text-warning]="!c.window_open">{{ windowLabel() }}</dd>
            </div>
          }
          @if (c.ad; as ad) {
            <div>
              <dt>Llegó por el anuncio</dt>
              <dd>
                @if (adUrl(ad.source_url); as url) {
                  <a
                    class="font-semibold text-primary hover:underline"
                    [href]="url"
                    target="_blank"
                    rel="noopener noreferrer"
                    >{{ adName(ad) }}</a
                  >
                } @else {
                  {{ adName(ad) }}
                }
              </dd>
            </div>
          }
        </dl>
      </div>
    }
  `,
  styles: [
    `
      :host {
        @apply block;
      }
      /* The badge is 24px tall; a finger gets a taller area below and beside it. */
      .crm-info__trigger::after {
        content: '';
        @apply absolute -inset-x-2 -bottom-2 top-0;
      }
      /* Narrow pane: the panel hangs from the header, as wide as it. */
      .crm-info__panel {
        @apply inset-x-3;
      }
      .crm-info__list > div {
        @apply flex items-start justify-between gap-3 py-1;
      }
      .crm-info__list dt {
        @apply shrink-0 text-text-secondary;
      }
      .crm-info__list dd {
        @apply min-w-0 break-words text-right font-medium;
      }
      /* Wide pane (container of the thread header): it hangs from the badge. */
      @container (min-width: 38rem) {
        :host {
          @apply relative;
        }
        .crm-info__panel {
          @apply left-0 right-auto w-80;
        }
      }
    `,
  ],
})
export class ConversationInfoComponent {
  readonly conversation = input.required<CrmConversation>();
  /** Only WhatsApp chats an AI of a flow attends. */
  readonly showAgent = input(false);

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly trigger = viewChild.required<ElementRef<HTMLButtonElement>>('trigger');
  /** Memoized: a refresh of the same chat keeps the panel open. */
  private readonly conversationId = computed(() => this.conversation().id);
  protected readonly open = linkedSignal({
    source: this.conversationId,
    computation: () => false,
  });

  protected readonly statusMeta = computed(
    () =>
      CONVERSATION_STATUS_META[this.conversation().status] ?? CONVERSATION_STATUS_META.open,
  );
  protected readonly channel = computed(
    () => CHANNEL_META[this.conversation().channel] ?? CHANNEL_META.whatsapp,
  );
  protected readonly contact = computed(() => contactLabel(this.conversation()));
  protected readonly contactTerm = computed(() => {
    const c = this.conversation();
    if (c.channel === 'email') return 'Correo';
    return c.contact_hidden_phone ? 'Contacto' : 'Teléfono';
  });
  protected readonly assignee = computed(() => personName(this.conversation().assigned_user));
  protected readonly replies = computed(() => {
    const state = this.conversation().agent_state;
    if (!state || state.replies_cap === null || state.replies_cap === undefined) return '';
    return `${state.replies_count} de ${state.replies_cap}`;
  });
  protected readonly windowLabel = computed(() => {
    const c = this.conversation();
    if (!c.window_open || !c.window_expires_at) return 'Cerrada';
    return `Abierta hasta ${timeLabel(c.window_expires_at)}`;
  });
  protected readonly adName = adLabel;
  protected readonly adUrl = safeAdUrl;

  constructor() {
    effect((onCleanup) => {
      if (!this.open()) return;
      // Capture: the «⋯» menu beside it stops the propagation of its click.
      const onClick = (event: MouseEvent) => {
        if (!event.composedPath().includes(this.host)) this.open.set(false);
      };
      const onKeydown = (event: KeyboardEvent) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        this.open.set(false);
        this.trigger().nativeElement.focus();
      };
      document.addEventListener('click', onClick, true);
      document.addEventListener('keydown', onKeydown);
      onCleanup(() => {
        document.removeEventListener('click', onClick, true);
        document.removeEventListener('keydown', onKeydown);
      });
    });
  }

  /** Tab past the last element closes it; a click on its own text does not. */
  protected onFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget as Node | null;
    if (next && !this.host.contains(next)) this.open.set(false);
  }
}
