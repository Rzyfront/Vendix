import { Component, computed, effect, inject, input, model, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  ButtonComponent,
  ModalComponent,
  SelectorComponent,
  TextareaComponent,
  ToggleComponent,
} from '../../../../../../../shared/components';
import type { SelectorOption } from '../../../../../../../shared/components';
import type { CrmNoteKind } from '../../../crm/shared/crm.interface';
import { CustomerProfileStore } from '../customer-profile.store';

const ACTIVITY_KINDS: SelectorOption[] = [
  { value: 'call', label: 'Llamada' },
  { value: 'meeting', label: 'Reunión' },
  { value: 'visit', label: 'Visita' },
  { value: 'other', label: 'Otra actividad' },
];

/**
 * Quick action «Nota» and «Llamada o actividad» of the customer profile
 * (QUI-1219 S2): both are CRM notes, the activity one carries a `kind`.
 */
@Component({
  selector: 'app-customer-profile-note-modal',
  standalone: true,
  imports: [FormsModule, ButtonComponent, ModalComponent, SelectorComponent, TextareaComponent, ToggleComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="isActivity() ? 'Registrar llamada o actividad' : 'Agregar nota'"
      [subtitle]="isActivity() ? 'Queda en la línea de tiempo del cliente.' : 'Una nota interna sobre el cliente.'"
      size="sm"
    >
      <div class="flex flex-col gap-4">
        @if (isActivity()) {
          <app-selector
            label="Tipo de actividad"
            [options]="kindOptions"
            [ngModel]="kind()"
            (ngModelChange)="kind.set($event || 'call')"
          ></app-selector>
        }
        <app-textarea
          [label]="isActivity() ? '¿Qué pasó?' : 'Nota'"
          [required]="isActivity()"
          [rows]="4"
          [placeholder]="isActivity() ? 'Resume la conversación o el resultado' : 'Escribe una nota sobre el cliente...'"
          [ngModel]="body()"
          (ngModelChange)="body.set($event)"
        ></app-textarea>
        @if (!isActivity()) {
          <app-toggle
            label="Fijar arriba"
            data-testid="note-pinned"
            [checked]="pinned()"
            (changed)="pinned.set($event)"
          ></app-toggle>
        }
      </div>

      <div slot="footer" class="flex flex-wrap justify-end gap-3">
        <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Cancelar</app-button>
        <app-button
          variant="primary"
          size="md"
          [disabled]="!body().trim()"
          [loading]="store.savingNote()"
          (clicked)="save()"
        >
          Guardar
        </app-button>
      </div>
    </app-modal>
  `,
})
export class CustomerProfileNoteModalComponent {
  protected readonly store = inject(CustomerProfileStore);

  readonly isOpen = model(false);
  readonly mode = input<'note' | 'activity'>('note');

  protected readonly kindOptions = ACTIVITY_KINDS;
  protected readonly isActivity = computed(() => this.mode() === 'activity');
  protected readonly body = signal('');
  protected readonly pinned = signal(false);
  protected readonly kind = signal<CrmNoteKind>('call');

  constructor() {
    // Every opening starts clean.
    effect(() => {
      if (this.isOpen()) untracked(() => this.reset());
    });
    // The route reuses this component across customers: a draft written for
    // the previous customer is never saved on the new one (r5 H5).
    let shownFor = this.store.customerId();
    effect(() => {
      const customerId = this.store.customerId();
      if (customerId === shownFor) return;
      shownFor = customerId;
      untracked(() => {
        this.isOpen.set(false);
        this.reset();
      });
    });
  }

  protected async save(): Promise<void> {
    const body = this.body().trim();
    if (!body) return;
    const activity = this.isActivity();
    const saved = await this.store.addNote({
      body,
      is_pinned: activity ? false : this.pinned(),
      kind: activity ? this.kind() : 'note',
    });
    if (saved) {
      this.reset();
      this.isOpen.set(false);
    }
  }

  private reset(): void {
    this.body.set('');
    this.pinned.set(false);
    this.kind.set('call');
  }
}
