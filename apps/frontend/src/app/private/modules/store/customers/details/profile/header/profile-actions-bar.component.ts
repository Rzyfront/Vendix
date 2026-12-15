import { Component, computed, effect, inject, output, signal, untracked, viewChild } from '@angular/core';
import { Router } from '@angular/router';
import {
  DropdownComponent,
  IconComponent,
  ToastService,
} from '../../../../../../../shared/components';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import {
  WHATSAPP_USERNAME_UNREACHABLE,
  whatsappUsernameLabel,
} from '../../../../../../../shared/utils/whatsapp-username.util';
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

/** Contact chip (phone, email, WhatsApp): 32 px pill, same family as the CRM tag chips. */
const CONTACT_CHIP =
  'inline-flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-full border border-border bg-surface px-3 text-sm text-text-primary hover:border-primary/25 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20';

/** Same pill without an action: the user name of somebody who cannot be reached yet. */
const STATIC_CHIP =
  'inline-flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-full border border-border bg-surface px-3 text-sm text-text-secondary';

/** «Agregar teléfono / correo»: dashed pill, like «+ Etiqueta». */
const ADD_CHIP =
  'inline-flex h-8 shrink-0 items-center gap-1 rounded-full border border-dashed border-border px-3 text-xs font-semibold text-text-secondary hover:bg-primary/5 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20';

/** Quick action chip (Nota, Tarea, Registro de actividad): compact, never a big button row. */
const ACTION_CHIP =
  'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface px-3 text-xs font-semibold text-text-secondary hover:border-primary/25 hover:bg-primary/5 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20';

/**
 * Contact chips and quick actions of the customer profile (QUI-1219 S2,
 * QUI-1250 S2/S3). Lives INSIDE the profile header: its host has no box, so
 * the contact row and the actions row are items of the header layout, which
 * orders them (phone: identity → contact → indicators → actions; desktop:
 * contact and actions share one line). The email and WhatsApp chips ARE the
 * «Correo» and «WhatsApp» actions (one element each, never twice). It owns
 * the modals each action opens; everything it does lands in the timeline
 * through the `CustomerProfileStore`. «Agregar teléfono / correo» asks the
 * header to open «Editar» (`editRequested`).
 */
@Component({
  selector: 'app-customer-profile-actions',
  standalone: true,
  host: { class: 'contents' },
  imports: [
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
      Contact: what exists is a clickable chip; what is missing, a short
      «Agregar». Desktop: indented under the name (48 px avatar + 16 px gap).
    -->
    <div
      class="order-2 flex min-w-0 basis-full flex-wrap items-center gap-1.5 lg:flex-auto lg:pl-16"
      role="group"
      aria-label="Contacto del cliente"
      data-testid="contact-chips"
    >
      @if (phone(); as phone) {
        <a
          [href]="'tel:' + phoneHref()"
          [class]="contactChip"
          [attr.title]="'Llamar al ' + phone"
          data-testid="contact-phone"
        >
          <app-icon name="phone" [size]="14" class="shrink-0 text-primary"></app-icon>
          <span class="whitespace-nowrap">{{ phone }}</span>
        </a>
      } @else if (store.canUpdate()) {
        <button type="button" [class]="addChip" data-testid="add-phone" (click)="editRequested.emit()">
          <app-icon name="plus" [size]="12"></app-icon>
          Agregar teléfono
        </button>
      }

      @if (email(); as email) {
        @if (store.canMessage()) {
          <button
            type="button"
            [class]="contactChip"
            [attr.title]="'Escribir un correo a ' + email"
            data-testid="action-email"
            (click)="emailOpen.set(true)"
          >
            <app-icon name="mail" [size]="14" class="shrink-0 text-primary"></app-icon>
            <span class="truncate">{{ email }}</span>
          </button>
        } @else {
          <a
            [href]="'mailto:' + email"
            [class]="contactChip"
            [attr.title]="'Escribir un correo a ' + email"
            data-testid="contact-email"
          >
            <app-icon name="mail" [size]="14" class="shrink-0 text-primary"></app-icon>
            <span class="truncate">{{ email }}</span>
          </a>
        }
      } @else if (store.canUpdate()) {
        <button type="button" [class]="addChip" data-testid="add-email" (click)="editRequested.emit()">
          <app-icon name="plus" [size]="12"></app-icon>
          Agregar correo
        </button>
      }

      @if (canWrite() && store.canMessage()) {
        <button
          type="button"
          [class]="contactChip"
          title="Escribir por WhatsApp desde la Bandeja"
          data-testid="action-whatsapp"
          (click)="whatsappOpen.set(true)"
        >
          <app-icon name="message-circle" [size]="14" class="shrink-0 text-primary"></app-icon>
          <span class="truncate">{{ whatsappUser() ? 'WhatsApp · ' + whatsappUser() : 'WhatsApp' }}</span>
        </button>
      } @else if (whatsappUser(); as user) {
        <span [class]="staticChip" title="Usuario de WhatsApp" data-testid="contact-whatsapp-user">
          <app-icon name="message-circle" [size]="14" class="shrink-0 text-text-secondary"></app-icon>
          <span class="truncate">{{ user }}</span>
        </span>
        @if (unreachable()) {
          <p class="basis-full text-xs text-text-secondary" data-testid="whatsapp-user-reason">
            {{ unreachableReason }}
          </p>
        }
      }
    </div>

    <!--
      «Más» sits outside the scrolling row: an overflow-x container also clips
      vertically, and the dropdown panel is absolute (no overlay), so inside
      the row its options were cut off (r2 H1).
    -->
    <div
      class="order-4 flex min-w-0 basis-full items-center gap-1.5 lg:order-2 lg:ml-auto lg:basis-auto"
      role="toolbar"
      aria-label="Acciones rápidas"
      data-testid="actions-toolbar"
    >
      <div
        class="-mx-1 flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-x-auto px-1 py-0.5"
        data-testid="actions-scroll"
      >
        @if (store.canUpdate()) {
          <button type="button" [class]="actionChip" data-testid="action-note" (click)="openNote('note')">
            <app-icon name="sticky-note" [size]="14"></app-icon>
            Nota
          </button>
        }
        @if (store.canManageTasks()) {
          <button type="button" [class]="actionChip" data-testid="action-task" (click)="taskOpen.set(true)">
            <app-icon name="check-square" [size]="14"></app-icon>
            Tarea
          </button>
        }
        @if (store.canUpdate()) {
          <button type="button" [class]="actionChip" data-testid="action-activity" (click)="openNote('activity')">
            <app-icon name="notebook-pen" [size]="14"></app-icon>
            Registro de actividad
          </button>
        }
      </div>
      @if (hasMoreActions()) {
        <app-dropdown align="right" size="sm" class="shrink-0" data-testid="action-more">
          <span dropdown-trigger class="inline-flex items-center gap-1.5">
            <app-icon name="more-horizontal" [size]="14"></app-icon>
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
              [disabled]="!canWrite() || openingLink()"
              [attr.title]="canWrite() ? null : 'El cliente no tiene teléfono registrado'"
              (click)="openPaymentLink()"
            >
              <app-icon name="link" [size]="16"></app-icon>
              Link de pago
            </button>
          }
        </app-dropdown>
      }
    </div>

    <!--
      Out of the flex flow (absolute, no size): empty modal hosts used to be
      flex items and each added a gap, the empty band under the actions (F6).
      The modals themselves are fixed overlays.
    -->
    <div class="absolute" data-testid="profile-modals">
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
    </div>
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
  protected readonly contactChip = CONTACT_CHIP;
  protected readonly staticChip = STATIC_CHIP;
  protected readonly addChip = ADD_CHIP;
  protected readonly actionChip = ACTION_CHIP;

  /** «Agregar teléfono / correo»: the header opens «Editar» (customer form). */
  readonly editRequested = output<void>();

  protected readonly noteOpen = signal(false);
  protected readonly noteMode = signal<'note' | 'activity'>('note');
  protected readonly emailOpen = signal(false);
  protected readonly whatsappOpen = signal(false);
  protected readonly taskOpen = signal(false);
  protected readonly linkOpen = signal(false);
  protected readonly linkConversation = signal<CrmConversation | null>(null);
  protected readonly openingLink = signal(false);

  protected readonly phone = computed(() => this.store.customer()?.phone?.trim() || '');
  protected readonly email = computed(() => this.store.customer()?.email?.trim() || '');
  /** «@laura.g», or '' without a WhatsApp user name (QUI-1257). */
  protected readonly whatsappUser = computed(() =>
    whatsappUsernameLabel(this.store.customer()?.whatsapp_username),
  );
  /** By the phone, or in the chat the customer already started. */
  protected readonly canWrite = computed(
    () => !!this.phone() || !!this.store.profile()?.has_whatsapp_chat,
  );
  /** Only once the profile answered: before that nobody knows if there is a chat. */
  protected readonly unreachable = computed(
    () => this.store.canMessage() && !!this.store.profile() && !this.canWrite(),
  );
  protected readonly unreachableReason = WHATSAPP_USERNAME_UNREACHABLE;
  /** `tel:` keeps only digits and the leading plus (spaces and dashes break some dialers). */
  protected readonly phoneHref = computed(() => this.phone().replace(/[^\d+]/g, ''));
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
