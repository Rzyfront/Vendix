import {
  Component,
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
import { firstValueFrom } from 'rxjs';
import { IconComponent, ToastService } from '../../../../../../../shared/components';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { CrmInboxService, CrmQuickRepliesService } from '../crm-inbox.service';
import {
  CrmConversation,
  CrmMessage,
  CrmQuickReply,
  CrmTemplateInput,
} from '../crm-inbox.interface';
import { newClientRequestId } from '../crm-inbox.utils';
import {
  filterQuickReplies,
  insertQuickReply,
  slashToken,
} from '../crm-quick-replies.utils';
import { TemplatePickerModalComponent } from './template-picker-modal.component';
import { PaymentLinkModalComponent } from './payment-link-modal.component';
import { QuotationsService } from '../../../../quotations/services/quotations.service';
import { QuotationFormModalComponent } from '../../../../quotations/components/quotation-form-modal/quotation-form-modal.component';
import type {
  CreateQuotationDto,
  QuotationFormSaveDto,
} from '../../../../quotations/interfaces/quotation.interface';

type ComposerMode = 'message' | 'note';

const MAX_LENGTH = 4096;
/** Rows of the «/» list; typing narrows it. */
const MAX_SUGGESTIONS = 8;

/** Shared with the customer profile «Link de pago» (QUI-1219 r2 H4). */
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

/**
 * Reply box of a conversation: free text, WhatsApp template or internal note.
 *
 * Each draft keeps one `client_request_id` until it is accepted, so a double
 * click or a retry after a network error never sends twice.
 */
@Component({
  selector: 'app-crm-message-composer',
  standalone: true,
  imports: [
    FormsModule,
    IconComponent,
    TemplatePickerModalComponent,
    PaymentLinkModalComponent,
    QuotationFormModalComponent,
  ],
  template: `
    <div class="border-t border-[var(--color-border)] bg-surface p-3">
      <div class="mb-2 flex items-center gap-2" role="tablist" aria-label="Tipo de mensaje">
        <button
          type="button"
          role="tab"
          class="inline-flex h-8 items-center gap-1 rounded-full px-3 text-xs font-semibold"
          [class]="mode() === 'message' ? 'bg-primary/10 text-primary-on-tint border border-primary/25' : 'border border-transparent text-[var(--color-text-secondary)] hover:bg-primary/5'"
          [attr.aria-selected]="mode() === 'message'"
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

      <div
        class="flex items-end gap-2 rounded-xl border p-2 focus-within:ring-2"
        [class]="mode() === 'note' ? 'border-warning/25 bg-warning/5 focus-within:ring-warning/20' : 'border-[var(--color-border)] bg-surface focus-within:ring-primary/20'"
      >
        <textarea
          #textarea
          class="max-h-40 min-h-10 flex-1 resize-none bg-transparent px-1 py-2 text-sm text-[var(--color-text-primary)] placeholder:text-[var(--color-text-secondary)] focus:outline-none disabled:cursor-not-allowed"
          rows="1"
          [attr.maxlength]="maxLength"
          [attr.aria-label]="mode() === 'note' ? 'Nota interna' : 'Mensaje'"
          [placeholder]="placeholder()"
          [disabled]="textDisabled()"
          [ngModel]="draft()"
          (ngModelChange)="onDraft($event)"
          (keydown)="onKeydown($event)"
        ></textarea>
        @if (mode() === 'message' && canReply()) {
          <button
            type="button"
            class="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-primary hover:bg-primary/10 disabled:opacity-50"
            aria-label="Enviar link de pago"
            [title]="windowClosed() ? windowClosedHint : 'Enviar link de pago'"
            data-testid="payment-link-button"
            [disabled]="sending()"
            (click)="openPaymentLink()"
          >
            <app-icon name="credit-card" [size]="16"></app-icon>
          </button>
          @if (canQuote()) {
            <button
              type="button"
              class="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-primary hover:bg-primary/10 disabled:opacity-50"
              aria-label="Enviar cotización"
              [title]="quoteHint()"
              data-testid="quotation-button"
              [disabled]="sending() || (!windowClosed() && !conversation().customer)"
              (click)="openQuotation()"
            >
              <app-icon name="file-plus" [size]="16"></app-icon>
            </button>
          }
        }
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
      </div>
      <p class="mt-1 text-xs text-[var(--color-text-secondary)]">
        @if (!canReply()) {
          No tienes permiso para responder en esta bandeja.
        } @else if (mode() === 'note') {
          Solo la ve tu equipo; el cliente no la recibe.
        } @else if (windowClosed()) {
          {{ windowClosedHint }}
        } @else {
          Ctrl + Enter para enviar · escribe «/» para usar una respuesta rápida.
        }
      </p>
    </div>

    <app-crm-template-picker-modal
      [(isOpen)]="templateOpen"
      [sending]="sending()"
      (picked)="sendTemplate($event)"
    ></app-crm-template-picker-modal>

    <app-crm-payment-link-modal
      [(isOpen)]="paymentOpen"
      [conversation]="conversation()"
      (sent)="sent.emit($event)"
    ></app-crm-payment-link-modal>

    @if (quotationOpen()) {
      <app-quotation-form-modal
        [initialCustomer]="conversation().customer"
        [customerLocked]="true"
        [saving]="quoting()"
        (save)="createAndShareQuotation($event)"
        (close)="quotationOpen.set(false)"
      ></app-quotation-form-modal>
    }
  `,
})
export class MessageComposerComponent {
  private readonly inbox = inject(CrmInboxService);
  private readonly quickRepliesApi = inject(CrmQuickRepliesService);
  private readonly quotations = inject(QuotationsService);
  private readonly auth = inject(AuthFacade);
  private readonly toast = inject(ToastService);
  private readonly templatePicker = viewChild(TemplatePickerModalComponent);
  private readonly textarea = viewChild<ElementRef<HTMLTextAreaElement>>('textarea');

  readonly conversation = input.required<CrmConversation>();
  readonly canReply = input(false);
  /** A message or note was accepted by the API. */
  readonly sent = output<CrmMessage>();

  protected readonly maxLength = MAX_LENGTH;
  protected readonly mode = signal<ComposerMode>('message');
  protected readonly draft = signal('');
  protected readonly sending = signal(false);
  protected readonly templateOpen = signal(false);
  protected readonly paymentOpen = signal(false);
  protected readonly quotationOpen = signal(false);
  protected readonly quoting = signal(false);
  protected readonly windowClosedHint = WINDOW_CLOSED_LINK_HINT;

  /** QUI-1218 · Active quick replies, loaded the first time «/» is typed. */
  protected readonly quickReplies = signal<CrmQuickReply[] | null>(null);
  protected readonly quickRepliesLoading = signal(false);
  protected readonly activeSuggestion = signal(0);
  /** Escape closes the list until the draft changes. */
  private readonly suggestionsDismissed = signal(false);
  private requestId = newClientRequestId();
  /** Separate from the text draft: a template is a different send. */
  private templateRequestId = newClientRequestId();

  /** Only the id: a refreshed copy of the same conversation keeps the draft. */
  private readonly conversationId = computed(() => this.conversation().id);

  protected readonly windowClosed = computed(() => isWhatsappWindowClosed(this.conversation()));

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
    () => !this.textDisabled() && this.draft().trim().length > 0,
  );

  /**
   * Creating a quotation and sending it (status `sent`) are the quotations
   * module's `create` and `update`; the backend checks `update` on share.
   */
  protected readonly canQuote = computed(
    () =>
      this.auth.isOwner() ||
      (this.auth.hasPermission('store:quotations:create') &&
        this.auth.hasPermission('store:quotations:update')),
  );

  protected readonly quoteHint = computed(() => {
    if (this.windowClosed()) return this.windowClosedHint;
    if (!this.conversation().customer) {
      return 'Vincula un cliente a la conversación para enviarle una cotización';
    }
    return 'Enviar cotización';
  });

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
    return 'Escribe un mensaje…';
  });

  constructor() {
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
        this.templateRequestId = newClientRequestId();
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
    const body = this.draft().trim();
    const id = this.conversation().id;
    this.sending.set(true);
    try {
      const message =
        this.mode() === 'note'
          ? await firstValueFrom(this.inbox.addNote(id, body))
          : await firstValueFrom(
              this.inbox.send(id, { body, client_request_id: this.requestId }),
            );
      this.resetDraft();
      this.sent.emit(message);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.sending.set(false);
    }
  }

  protected async sendTemplate(template: CrmTemplateInput): Promise<void> {
    if (this.sending()) return;
    const id = this.conversation().id;
    this.sending.set(true);
    try {
      const message = await firstValueFrom(
        this.inbox.send(id, {
          template,
          client_request_id: this.templateRequestId,
        }),
      );
      this.templateRequestId = newClientRequestId();
      this.templatePicker()?.reset();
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

  /**
   * QUI-1218 · Outside the WhatsApp 24 h window the link and the quotation
   * cannot go as free text: the approved-template picker opens instead.
   */
  protected openPaymentLink(): void {
    if (this.windowClosed()) return this.offerTemplate();
    this.paymentOpen.set(true);
  }

  protected openQuotation(): void {
    if (this.windowClosed()) return this.offerTemplate();
    if (!this.conversation().customer) return;
    this.quotationOpen.set(true);
  }

  private offerTemplate(): void {
    this.toast.info(this.windowClosedHint, undefined, 5000);
    this.templateOpen.set(true);
  }

  /** QUI-1218 · Creates the quotation with the quotations module and sends it to the chat. */
  protected async createAndShareQuotation(dto: QuotationFormSaveDto): Promise<void> {
    if (this.quoting()) return;
    if (!dto.items?.length) {
      this.toast.error('La cotización necesita al menos un producto.');
      return;
    }
    const conversationId = this.conversation().id;
    const createDto: CreateQuotationDto = { ...(dto as CreateQuotationDto), items: dto.items };
    this.quoting.set(true);
    try {
      const quotation = await firstValueFrom(this.quotations.createQuotation(createDto));
      try {
        const result = await firstValueFrom(
          this.inbox.shareQuotation(conversationId, quotation.id, newClientRequestId()),
        );
        if (result.quotation_sent === false) {
          this.toast.warning(
            `La cotización ${quotation.quotation_number} llegó al chat, pero sigue en borrador: márcala como enviada en Cotizaciones.`,
          );
        } else {
          this.toast.success(`Cotización ${quotation.quotation_number} enviada`);
        }
        this.quotationOpen.set(false);
        this.sent.emit(result.message);
      } catch (error) {
        // The quotation exists: say so, it can be sent from Cotizaciones.
        this.quotationOpen.set(false);
        this.toast.error(
          `La cotización ${quotation.quotation_number} se creó, pero no se pudo enviar: ${parseApiError(error).userMessage}`,
        );
      }
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.quoting.set(false);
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
