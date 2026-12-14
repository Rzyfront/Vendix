import { Component, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { Router } from '@angular/router';
import {
  ButtonComponent,
  DropdownComponent,
  IconComponent,
  ToastService,
} from '../../../../../../../shared/components';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { CrmService } from '../../../crm/shared/crm.service';
import { CrmInboxService } from '../../../crm/inbox/crm-inbox.service';
import type { CrmConversation } from '../../../crm/inbox/crm-inbox.interface';
import { PaymentLinkModalComponent } from '../../../crm/inbox/components/payment-link-modal.component';
import {
  isWhatsappWindowClosed,
  WINDOW_CLOSED_LINK_HINT,
} from '../../../crm/inbox/components/message-composer.component';
import { TaskFormModalComponent } from '../../../crm/shared/task-form-modal.component';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerProfileEmailModalComponent } from './profile-email-modal.component';
import { CustomerProfileNoteModalComponent } from './profile-note-modal.component';
import { CustomerProfileWhatsappModalComponent } from './profile-whatsapp-modal.component';
import { openCustomerConversation } from './open-customer-conversation';

const MENU_ITEM =
  'flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-text-primary hover:bg-primary/5 disabled:cursor-not-allowed disabled:opacity-50';

/**
 * Quick actions of the customer profile (QUI-1219 S2): note, email, WhatsApp,
 * task, call or activity and «Más» (order, quotation, booking, payment link).
 * It owns the modals each action opens; everything it does lands in the
 * timeline through the `CustomerProfileStore`.
 */
@Component({
  selector: 'app-customer-profile-actions',
  standalone: true,
  // No box of its own: the toolbar sticks along the whole profile (its
  // containing block is the page column) while the modals stay outside the
  // sticky layer, so the header never paints over them (r5 H2).
  host: { class: 'contents' },
  imports: [
    ButtonComponent,
    DropdownComponent,
    IconComponent,
    PaymentLinkModalComponent,
    TaskFormModalComponent,
    CustomerProfileEmailModalComponent,
    CustomerProfileNoteModalComponent,
    CustomerProfileWhatsappModalComponent,
  ],
  template: `
    <!--
      «Más» sits outside the scrolling row: an overflow-x container also clips
      vertically, and the dropdown panel is absolute (no overlay), so inside
      the row its options were cut off (r2 H1).
    -->
    <!--
      «Siempre visible» (r5 H2): sticks right under the sticky header, whose
      height the profile publishes as --profile-actions-top.
    -->
    <div
      class="sticky top-[var(--profile-actions-top,0px)] z-10 flex items-center gap-2 bg-background py-1"
      role="toolbar"
      aria-label="Acciones rápidas"
      data-testid="actions-toolbar"
    >
      <div
        class="-mx-1 flex min-w-0 flex-1 flex-nowrap items-center gap-2 overflow-x-auto px-1 pb-1"
        data-testid="actions-scroll"
      >
        @if (store.canUpdate()) {
          <app-button variant="outline" size="sm" data-testid="action-note" (clicked)="openNote('note')">
            <app-icon slot="icon" name="sticky-note" [size]="16"></app-icon>
            Nota
          </app-button>
        }
        @if (store.canMessage()) {
          <app-button
            variant="outline"
            size="sm"
            data-testid="action-email"
            [disabled]="!hasEmail()"
            [attr.title]="hasEmail() ? null : 'El cliente no tiene correo registrado'"
            (clicked)="emailOpen.set(true)"
          >
            <app-icon slot="icon" name="mail" [size]="16"></app-icon>
            Correo
          </app-button>
          <app-button
            variant="outline"
            size="sm"
            data-testid="action-whatsapp"
            [disabled]="!hasPhone()"
            [attr.title]="hasPhone() ? null : 'El cliente no tiene teléfono registrado'"
            (clicked)="whatsappOpen.set(true)"
          >
            <app-icon slot="icon" name="message-circle" [size]="16"></app-icon>
            WhatsApp
          </app-button>
        }
        @if (store.canManageTasks()) {
          <app-button variant="outline" size="sm" data-testid="action-task" (clicked)="taskOpen.set(true)">
            <app-icon slot="icon" name="check-square" [size]="16"></app-icon>
            Tarea
          </app-button>
        }
        @if (store.canUpdate()) {
          <app-button variant="outline" size="sm" data-testid="action-activity" (clicked)="openNote('activity')">
            <app-icon slot="icon" name="phone" [size]="16"></app-icon>
            Llamada o actividad
          </app-button>
        }
      </div>
      @if (hasMoreActions()) {
        <app-dropdown align="right" class="shrink-0 pb-1" data-testid="action-more">
          <span dropdown-trigger class="inline-flex items-center gap-2">
            <app-icon name="more-horizontal" [size]="16"></app-icon>
            Más
          </span>
          @if (store.canUsePos()) {
            <button dropdown-item type="button" role="menuitem" [class]="menuItem" data-testid="action-order" (click)="goToPos('order')">
              <app-icon name="shopping-cart" [size]="16"></app-icon>
              Crear pedido
            </button>
          }
          @if (store.canQuote()) {
            <button dropdown-item type="button" role="menuitem" [class]="menuItem" data-testid="action-quotation" (click)="goToPos('quotation')">
              <app-icon name="file-text" [size]="16"></app-icon>
              Crear cotización
            </button>
          }
          @if (store.canUsePos()) {
            <button dropdown-item type="button" role="menuitem" [class]="menuItem" data-testid="action-booking" (click)="goToPos('booking')">
              <app-icon name="calendar" [size]="16"></app-icon>
              Crear reserva
            </button>
          }
          @if (store.canMessage()) {
            <button
              dropdown-item
              type="button"
              role="menuitem"
              [class]="menuItem"
              data-testid="action-payment-link"
              [disabled]="!hasPhone() || openingLink()"
              [attr.title]="hasPhone() ? null : 'El cliente no tiene teléfono registrado'"
              (click)="openPaymentLink()"
            >
              <app-icon name="link" [size]="16"></app-icon>
              Link de pago
            </button>
          }
        </app-dropdown>
      }
    </div>

    <app-customer-profile-note-modal [(isOpen)]="noteOpen" [mode]="noteMode()"></app-customer-profile-note-modal>
    @if (store.canMessage()) {
      <app-customer-profile-email-modal [(isOpen)]="emailOpen"></app-customer-profile-email-modal>
      <app-customer-profile-whatsapp-modal [(isOpen)]="whatsappOpen"></app-customer-profile-whatsapp-modal>
      @if (linkConversation(); as conversation) {
        <app-crm-payment-link-modal
          [(isOpen)]="linkOpen"
          [conversation]="conversation"
          (sent)="store.afterInteraction()"
        ></app-crm-payment-link-modal>
      }
    }
    @if (store.canManageTasks()) {
      <app-crm-task-form-modal
        [(isOpen)]="taskOpen"
        [fixedCustomer]="store.formCustomer()"
        (saved)="store.afterTaskSaved()"
      ></app-crm-task-form-modal>
    }
  `,
})
export class CustomerProfileActionsComponent {
  protected readonly store = inject(CustomerProfileStore);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly crm = inject(CrmService);
  private readonly inbox = inject(CrmInboxService);

  private readonly dropdown = viewChild(DropdownComponent);

  protected readonly menuItem = MENU_ITEM;

  protected readonly noteOpen = signal(false);
  protected readonly noteMode = signal<'note' | 'activity'>('note');
  protected readonly emailOpen = signal(false);
  protected readonly whatsappOpen = signal(false);
  protected readonly taskOpen = signal(false);
  protected readonly linkOpen = signal(false);
  protected readonly linkConversation = signal<CrmConversation | null>(null);
  protected readonly openingLink = signal(false);

  protected readonly hasEmail = computed(() => !!this.store.customer()?.email);
  protected readonly hasPhone = computed(() => !!this.store.customer()?.phone);
  /** «Más» only shows when the person can use at least one of its options. */
  protected readonly hasMoreActions = computed(
    () => this.store.canUsePos() || this.store.canQuote() || this.store.canMessage(),
  );

  constructor() {
    // The route reuses this component across customers: the payment link
    // of the previous customer never stays mounted (r5 H5).
    let shownFor = this.store.customerId();
    effect(() => {
      const customerId = this.store.customerId();
      if (customerId === shownFor) return;
      shownFor = customerId;
      untracked(() => {
        this.linkOpen.set(false);
        this.linkConversation.set(null);
      });
    });
  }

  protected openNote(mode: 'note' | 'activity'): void {
    this.noteMode.set(mode);
    this.noteOpen.set(true);
  }

  /** The POS opens with the customer selected; quotation and booking are POS modes. */
  protected goToPos(kind: 'order' | 'quotation' | 'booking'): void {
    this.dropdown()?.close();
    const customer = this.store.customerId();
    if (!customer) return;
    const queryParams = kind === 'quotation' ? { mode: 'quotation', customer } : { customer };
    if (kind === 'booking') this.toast.info('Agrega el servicio para agendar la reserva.');
    void this.router.navigate(['/admin/pos'], { queryParams });
  }

  /**
   * Same rule as the inbox composer (r2 H4): outside the WhatsApp 24 h window
   * the link cannot go as free text, so it explains why and opens the
   * WhatsApp modal, whose composer offers the approved templates.
   */
  protected async openPaymentLink(): Promise<void> {
    this.dropdown()?.close();
    const customerId = this.store.customerId();
    if (!customerId || this.openingLink()) return;
    this.openingLink.set(true);
    try {
      const conversation = await openCustomerConversation(this.crm, this.inbox, customerId);
      // The person moved to another customer meanwhile: drop it (r2 H9).
      if (customerId !== this.store.customerId()) return;
      if (isWhatsappWindowClosed(conversation)) {
        this.toast.info(WINDOW_CLOSED_LINK_HINT, undefined, 5000);
        this.whatsappOpen.set(true);
        return;
      }
      this.linkConversation.set(conversation);
      this.linkOpen.set(true);
    } catch (error) {
      if (customerId === this.store.customerId()) {
        this.toast.error(parseApiError(error).userMessage);
      }
    } finally {
      this.openingLink.set(false);
    }
  }
}
