import { Component, computed, effect, inject, model, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
  SpinnerComponent,
} from '../../../../../../../shared/components';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { formatPanelDateTime } from '../../../../../../../shared/utils/date.util';
import { CrmService } from '../../../crm/shared/crm.service';
import { CrmInboxService } from '../../../crm/inbox/crm-inbox.service';
import { MessageComposerComponent } from '../../../crm/inbox/components/message-composer.component';
import type { CrmConversation } from '../../../crm/inbox/crm-inbox.interface';
import { INBOX_ROUTE } from '../../../crm/inbox/crm-inbox.utils';
import { CustomerProfileStore } from '../customer-profile.store';
import { openCustomerConversation } from './open-customer-conversation';

/**
 * Quick action «WhatsApp» of the customer profile (QUI-1219 S2): opens the
 * customer's conversation and shows the inbox composer, which already forces
 * free text inside the 24 h window and an approved template outside of it.
 */
@Component({
  selector: 'app-customer-profile-whatsapp-modal',
  standalone: true,
  imports: [
    RouterLink,
    ButtonComponent,
    IconComponent,
    ModalComponent,
    SpinnerComponent,
    MessageComposerComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="Enviar WhatsApp"
      [subtitle]="store.displayName()"
      size="md"
    >
      <div class="flex flex-col gap-3">
        @if (loading()) {
          <div class="flex justify-center py-6" role="status" aria-label="Abriendo conversación">
            <app-spinner></app-spinner>
          </div>
        } @else if (error(); as message) {
          <div class="flex flex-col items-start gap-2">
            <p class="text-sm text-error" role="alert" data-testid="whatsapp-error">{{ message }}</p>
            <app-button variant="outline" size="sm" (clicked)="open()">Reintentar</app-button>
          </div>
        } @else if (conversation(); as conv) {
          <p class="flex items-start gap-2 text-sm text-text-secondary" data-testid="window-state">
            <app-icon name="clock" [size]="14"></app-icon>
            <span>{{ windowLine() }}</span>
          </p>
          <app-crm-message-composer
            [conversation]="conv"
            [canReply]="canReply()"
            (sent)="onSent()"
          ></app-crm-message-composer>
          <a
            class="inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
            [routerLink]="inboxRoute"
            [queryParams]="{ c: conv.id }"
          >
            <app-icon name="external-link" [size]="12"></app-icon>
            Abrir en la Bandeja
          </a>
        }
      </div>
    </app-modal>
  `,
})
export class CustomerProfileWhatsappModalComponent {
  protected readonly store = inject(CustomerProfileStore);
  private readonly crm = inject(CrmService);
  private readonly inbox = inject(CrmInboxService);
  private readonly settings = inject(StoreSettingsFacade);

  readonly isOpen = model(false);

  protected readonly inboxRoute = INBOX_ROUTE;
  protected readonly conversation = signal<CrmConversation | null>(null);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);

  /** Same rule as the inbox screen (the modal only mounts with it, kept for the composer). */
  protected readonly canReply = this.store.canMessage;

  protected readonly windowLine = computed(() => {
    const conv = this.conversation();
    if (!conv) return '';
    if (conv.window_open) {
      const until = conv.window_expires_at
        ? formatPanelDateTime(conv.window_expires_at, this.settings.timezone())
        : '';
      return `Dentro de la ventana de 24 h: puedes escribir texto libre${until ? ` hasta ${until}` : ''}.`;
    }
    return 'Fuera de la ventana de 24 h: debes elegir una plantilla aprobada.';
  });

  constructor() {
    effect(() => {
      if (this.isOpen()) untracked(() => void this.open());
      else untracked(() => this.conversation.set(null));
    });
    // Switching customer with the modal open: reopen for the new one (r2 H9).
    let shownFor = this.store.customerId();
    effect(() => {
      const customerId = this.store.customerId();
      if (customerId === shownFor) return;
      shownFor = customerId;
      untracked(() => {
        this.conversation.set(null);
        if (this.isOpen()) void this.open();
      });
    });
  }

  protected async open(): Promise<void> {
    const customerId = this.store.customerId();
    if (!customerId) return;
    this.loading.set(true);
    this.error.set(null);
    try {
      const conversation = await openCustomerConversation(this.crm, this.inbox, customerId);
      // Another customer meanwhile: never mount the previous one's chat (r2 H9).
      if (customerId === this.store.customerId()) this.conversation.set(conversation);
    } catch (error) {
      if (customerId === this.store.customerId()) this.error.set(parseApiError(error).userMessage);
    } finally {
      if (customerId === this.store.customerId()) this.loading.set(false);
    }
  }

  protected async onSent(): Promise<void> {
    this.store.afterInteraction();
    const current = this.conversation();
    if (!current) return;
    try {
      this.conversation.set(await firstValueFrom(this.inbox.get(current.id)));
    } catch {
      // The message already went out; the window state refreshes on the next opening.
    }
  }
}
