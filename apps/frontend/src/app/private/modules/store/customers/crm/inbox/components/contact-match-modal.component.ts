import { Component, computed, effect, input, model, output, signal, untracked } from '@angular/core';
import { ButtonComponent, ModalComponent } from '../../../../../../../shared/components';
import { customerContactLabel, customerDisplayName } from '../../../../../../../shared/utils/customer-display-name.util';
import { whatsappUsernameLabel } from '../../../../../../../shared/utils/whatsapp-username.util';
import { CrmContactMatch } from '../crm-inbox.interface';
import type { ContactNoun } from '../crm-inbox.utils';

/**
 * QUI-1256 · Says which customer of the store a conversation belongs to: when
 * several have the same number or email (`choose`), or when the one being
 * created already exists (`duplicate`). Presentational: the parent links.
 */
@Component({
  selector: 'app-crm-contact-match-modal',
  standalone: true,
  imports: [ButtonComponent, ModalComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="copy().title"
      size="md"
    >
      <p class="mb-3 text-sm text-[var(--color-text-secondary)]">{{ copy().description }}</p>
      <div
        class="flex flex-col gap-2"
        role="radiogroup"
        aria-label="Clientes que coinciden"
        data-testid="contact-matches"
      >
        @for (match of matches(); track match.id) {
          <label
            class="flex cursor-pointer items-start gap-3 rounded-xl border p-3 hover:bg-primary/5"
            [class]="
              selected() === match.id
                ? 'border-primary/25 bg-primary/10'
                : 'border-[var(--color-border)] bg-surface'
            "
          >
            <input
              type="radio"
              name="crm-contact-match"
              class="mt-1 shrink-0 accent-[var(--color-primary)]"
              [checked]="selected() === match.id"
              (change)="selected.set(match.id)"
            />
            <span class="min-w-0 flex-1">
              <span class="block break-words text-sm font-semibold text-[var(--color-text-primary)]">
                {{ name(match) }}
              </span>
              @if (details(match); as text) {
                <span class="block break-words text-xs text-[var(--color-text-secondary)]">
                  {{ text }}
                </span>
              }
            </span>
          </label>
        }
      </div>

      <div slot="footer" class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <app-button variant="outline" size="md" [disabled]="saving()" (clicked)="isOpen.set(false)">
          {{ copy().dismiss }}
        </app-button>
        <app-button
          variant="primary"
          size="md"
          [disabled]="selected() === null"
          [loading]="saving()"
          (clicked)="confirm()"
        >
          {{ copy().confirm }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class ContactMatchModalComponent {
  readonly isOpen = model(false);
  readonly matches = input<CrmContactMatch[]>([]);
  readonly mode = input<'choose' | 'duplicate'>('choose');
  /** What the conversation and the customers have in common. */
  readonly noun = input<ContactNoun>('número');
  readonly saving = input(false);
  /** The customer the person chose. */
  readonly link = output<CrmContactMatch>();

  protected readonly selected = signal<number | null>(null);

  protected readonly copy = computed(() => {
    if (this.mode() === 'duplicate') {
      return {
        title: 'Este cliente ya existe',
        description: 'Ya está en tu tienda y no se creará otra vez. Puedes vincularle esta conversación.',
        dismiss: 'Volver al formulario',
        confirm: 'Vincular al existente',
      };
    }
    return {
      title: 'Elegir cliente',
      description:
        this.matches().length > 1
          ? `Varios clientes tienen este ${this.noun()}. Elige quién escribe.`
          : `Este cliente tiene el mismo ${this.noun()}. Confirma si es quien escribe.`,
      dismiss: 'Cancelar',
      confirm: 'Vincular',
    };
  });

  constructor() {
    // Every opening starts clean; a single candidate is already chosen.
    effect(() => {
      if (!this.isOpen()) return;
      const matches = this.matches();
      untracked(() => this.selected.set(matches.length === 1 ? matches[0].id : null));
    });
  }

  protected name(match: CrmContactMatch): string {
    return customerDisplayName(match, customerContactLabel(match));
  }

  protected details(match: CrmContactMatch): string {
    return [
      match.document_number,
      match.phone,
      whatsappUsernameLabel(match.whatsapp_username),
      match.email,
    ]
      .filter(Boolean)
      .join(' · ');
  }

  protected confirm(): void {
    const match = this.matches().find((item) => item.id === this.selected());
    if (match) this.link.emit(match);
  }
}
