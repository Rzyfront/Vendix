import { Component, DestroyRef, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { IconComponent, ToastService } from '../../../../../../../shared/components';
import type { AddressPayload } from '../../../../../../../shared/components';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { customerDisplayName } from '../../../../../../../shared/utils/customer-display-name.util';
import { CustomerModalComponent } from '../../../components/customer-modal/customer-modal.component';
import type { CreateCustomerRequest } from '../../../models/customer.model';
import { CustomersService } from '../../../services/customers.service';
import { translateCustomerError } from '../../../utils/customer-error.translator';
import { CrmContactMatch, CrmConversation } from '../crm-inbox.interface';
import { CrmInboxService } from '../crm-inbox.service';
import { contactNoun, contactPrefill } from '../crm-inbox.utils';
import { ContactMatchModalComponent } from './contact-match-modal.component';

const ALREADY_LINKED = 'CRM_INBOX_006';
const ALREADY_EXISTS = 'CRM_INBOX_007';

/**
 * QUI-1256 · Who is writing, when the conversation has no customer: one line
 * under the header with «Crear cliente», or «Elegir cliente» when several
 * customers of the store have that number or email.
 *
 * Opening such a conversation asks the server to look for its customer again.
 * Later links (a message, a customer registered elsewhere) arrive through the
 * real time of the inbox, so nothing is polled here.
 */
@Component({
  selector: 'app-crm-conversation-customer',
  standalone: true,
  imports: [IconComponent, CustomerModalComponent, ContactMatchModalComponent],
  template: `
    @if (notice(); as n) {
      <div
        class="flex items-center gap-3 border-b border-[var(--color-border)] bg-background px-3 py-1"
        data-testid="customer-notice"
      >
        <p class="min-w-0 flex-1 text-xs text-[var(--color-text-secondary)]">{{ n.text }}</p>
        <button
          type="button"
          class="inline-flex h-10 shrink-0 items-center gap-1 rounded-full border border-primary/25 bg-primary/10 px-3 text-xs font-semibold text-primary-on-tint hover:bg-primary/15 disabled:opacity-50 sm:h-8"
          data-testid="customer-notice-action"
          [disabled]="saving()"
          (click)="n.create ? openCreate() : openChoose()"
        >
          <app-icon [name]="n.icon" [size]="12"></app-icon>
          {{ n.action }}
        </button>
      </div>
    }

    @defer (when createOpen()) {
      <app-customer-modal
        [isOpen]="createOpen()"
        [customer]="null"
        [nameOnlyRequired]="true"
        [initialValues]="prefill()"
        [loading]="saving()"
        (isOpenChange)="createOpen.set($event)"
        (closed)="createOpen.set(false)"
        (addressData)="pendingAddress.set($event)"
        (save)="create($event)"
      ></app-customer-modal>
    }

    <app-crm-contact-match-modal
      [(isOpen)]="matchOpen"
      [matches]="duplicates() ?? matches()"
      [mode]="duplicates() ? 'duplicate' : 'choose'"
      [noun]="noun()"
      [saving]="saving()"
      (link)="link($event)"
    ></app-crm-contact-match-modal>
  `,
})
export class ConversationCustomerComponent {
  private readonly inbox = inject(CrmInboxService);
  private readonly customers = inject(CustomersService);
  private readonly toast = inject(ToastService);

  readonly conversation = input.required<CrmConversation>();
  /** `store:crm_inbox:manage`: link the conversation to a customer. */
  readonly canLink = input(false);
  /** Besides, `store:customers:create`. */
  readonly canCreate = input(false);
  /** The conversation was linked: the page shows the name and the profile link. */
  readonly changed = output<CrmConversation>();

  protected readonly createOpen = signal(false);
  protected readonly matchOpen = signal(false);
  protected readonly saving = signal(false);
  /** Fixed when the form opens: a refresh of the chat never touches it. */
  protected readonly prefill = signal<Partial<CreateCustomerRequest> | null>(null);
  protected readonly pendingAddress = signal<AddressPayload | null>(null);
  /** Customers that already exist with what was typed in the form. */
  protected readonly duplicates = signal<CrmContactMatch[] | null>(null);
  private readonly found = signal<{ id: number; matches: CrmContactMatch[] } | null>(null);
  private seq = 0;
  private destroyed = false;

  private readonly conversationId = computed(() => this.conversation().id);
  private readonly linkedId = computed(() => this.conversation().customer?.id ?? null);
  protected readonly noun = computed(() => contactNoun(this.conversation()));
  /** Only the candidates of the conversation on screen; null while looking. */
  private readonly detected = computed(() => {
    const found = this.found();
    return found?.id === this.conversationId() ? found.matches : null;
  });
  protected readonly matches = computed(() => this.detected() ?? []);

  protected readonly notice = computed(() => {
    // Until the server answers, nobody can say that the contact is unknown.
    if (this.linkedId() !== null || this.detected() === null) return null;
    const total = this.matches().length;
    if (total > 0) {
      if (!this.canLink()) return null;
      return total > 1
        ? {
            create: false,
            icon: 'users',
            text: `Varios clientes tienen este ${this.noun()}.`,
            action: 'Elegir cliente',
          }
        : {
            create: false,
            icon: 'user-check',
            text: `Un cliente tiene este ${this.noun()}.`,
            action: 'Vincular cliente',
          };
    }
    if (!this.canCreate()) return null;
    return {
      create: true,
      icon: 'user-plus',
      text: `Este ${this.noun()} no está en tus clientes.`,
      action: 'Crear cliente',
    };
  });

  constructor() {
    effect(() => {
      const id = this.conversationId();
      untracked(() => {
        this.seq++;
        this.close();
        if (this.linkedId() === null) void this.detect(id);
      });
    });
    // Linked from elsewhere while a window was open (its own save closes it).
    effect(() => {
      if (this.linkedId() === null) return;
      untracked(() => {
        if (this.saving() || !(this.createOpen() || this.matchOpen())) return;
        this.close();
        const name = customerDisplayName(this.conversation().customer, 'un cliente');
        this.toast.info(`La conversación ya quedó vinculada a ${name}.`);
      });
    });
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      this.seq++;
    });
  }

  protected openCreate(): void {
    this.duplicates.set(null);
    this.pendingAddress.set(null);
    this.prefill.set(contactPrefill(this.conversation()));
    this.createOpen.set(true);
  }

  protected openChoose(): void {
    this.duplicates.set(null);
    this.matchOpen.set(true);
  }

  protected async create(data: CreateCustomerRequest): Promise<void> {
    if (this.saving()) return;
    const id = this.conversationId();
    const address = this.pendingAddress();
    this.pendingAddress.set(null);
    this.saving.set(true);
    try {
      const conversation = await firstValueFrom(this.inbox.createCustomer(id, data));
      this.finish(conversation, 'Cliente creado y vinculado a la conversación');
      if (address && conversation.customer) {
        await this.saveAddress(conversation.customer.id, address);
      }
    } catch (error) {
      const { errorCode, details } = parseApiError(error);
      const matches = errorCode === ALREADY_EXISTS ? readMatches(details) : [];
      if (matches.length > 0) {
        // The form stays open underneath: the person can also fix the data.
        this.duplicates.set(matches);
        this.matchOpen.set(true);
      } else {
        await this.fail(id, error);
      }
    } finally {
      this.saving.set(false);
    }
  }

  protected async link(match: CrmContactMatch): Promise<void> {
    if (this.saving()) return;
    const id = this.conversationId();
    this.saving.set(true);
    try {
      const conversation = await firstValueFrom(this.inbox.linkCustomer(id, match.id));
      const name = customerDisplayName(conversation.customer, 'el cliente');
      this.finish(conversation, `Conversación vinculada a ${name}`);
    } catch (error) {
      await this.fail(id, error);
    } finally {
      this.saving.set(false);
    }
  }

  /** Quiet on failure: the notice still works and the server checks again. */
  private async detect(id: number): Promise<void> {
    const seq = this.seq;
    try {
      const { conversation, matches } = await firstValueFrom(this.inbox.detectCustomer(id));
      if (seq !== this.seq) return;
      if (conversation.customer) this.changed.emit(conversation);
      else this.found.set({ id, matches });
    } catch {
      // The conversation itself reports its own errors.
      if (seq === this.seq) this.found.set({ id, matches: [] });
    }
  }

  private finish(conversation: CrmConversation, message: string): void {
    this.toast.success(message);
    this.notify(conversation);
    if (this.conversationId() === conversation.id) this.close();
  }

  private async fail(id: number, error: unknown): Promise<void> {
    const { errorCode, userMessage } = parseApiError(error);
    this.toast.error(
      errorCode?.startsWith('CRM_INBOX_') ? userMessage : translateCustomerError(error),
    );
    if (errorCode !== ALREADY_LINKED) return;
    // Somebody chose a customer first: show it instead of this form.
    if (this.conversationId() === id) this.close();
    try {
      this.notify(await firstValueFrom(this.inbox.get(id)));
    } catch {
      // The next refresh of the inbox brings it.
    }
  }

  private notify(conversation: CrmConversation): void {
    if (!this.destroyed) this.changed.emit(conversation);
  }

  private close(): void {
    this.createOpen.set(false);
    this.matchOpen.set(false);
    this.duplicates.set(null);
    this.pendingAddress.set(null);
  }

  /** The form hands the address apart: it needs the id of the new customer. */
  private async saveAddress(customerId: number, address: AddressPayload): Promise<void> {
    try {
      await firstValueFrom(
        this.customers.createCustomerAddress({
          address_line_1: address.address_line1 ?? '',
          address_line_2: address.address_line2 ?? undefined,
          city: address.city ?? '',
          state: address.state_province ?? '',
          country: address.country_code ?? '',
          postal_code: address.postal_code ?? undefined,
          type: 'shipping',
          is_primary: true,
          customer_id: customerId,
          latitude: address.latitude != null ? String(address.latitude) : undefined,
          longitude: address.longitude != null ? String(address.longitude) : undefined,
          municipality_code: address.municipality_code || undefined,
        }),
      );
    } catch {
      this.toast.error('El cliente quedó creado, pero no se pudo guardar su dirección.');
    }
  }
}

/** `details.matches` of `CRM_INBOX_007`. */
function readMatches(details: unknown): CrmContactMatch[] {
  const matches = (details as { matches?: unknown } | null)?.matches;
  return Array.isArray(matches) ? (matches as CrmContactMatch[]) : [];
}
