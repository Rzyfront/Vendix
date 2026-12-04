import { Component, computed, effect, input, model, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';

import {
  ButtonComponent,
  ModalComponent,
  SelectorComponent,
  type SelectorOption,
} from '../../../../../shared/components/index';

/** F7b · F7-R13/R17: pick (or change) the primary store of one employee. */
@Component({
  selector: 'app-org-employee-store-modal',
  standalone: true,
  imports: [FormsModule, ModalComponent, ButtonComponent, SelectorComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      (cancel)="onClose()"
      title="Asignar tienda principal"
      size="md"
    >
      <div class="p-4 space-y-3">
        <p class="text-sm text-text-secondary">
          Elige el establecimiento al que pertenece <strong>{{ employeeName() }}</strong>.
          Sus costos y reportes se agrupan por esa tienda.
        </p>
        <app-selector
          label="Tienda principal"
          [ngModel]="selected()"
          (ngModelChange)="selected.set($event)"
          [options]="storeOptions()"
          placeholder="Elige el establecimiento"
          [required]="true"
        ></app-selector>
      </div>
      <div slot="footer">
        <div class="flex items-center justify-end gap-3 p-3 bg-[var(--color-surface-secondary)] rounded-b-xl border-t border-border">
          <app-button variant="outline" (clicked)="onClose()">Cancelar</app-button>
          <app-button
            variant="primary"
            (clicked)="confirm()"
            [disabled]="selected() === null || submitting()"
            [loading]="submitting()"
          >
            Guardar tienda
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class OrgEmployeeStoreModalComponent {
  readonly isOpen = model<boolean>(false);
  readonly employeeName = input('');
  readonly currentStoreId = input<number | null>(null);
  readonly stores = input<ReadonlyArray<{ id: number; name: string }>>([]);
  readonly submitting = input(false);
  readonly save = output<number>();

  readonly selected = signal<number | null>(null);
  readonly storeOptions = computed<SelectorOption[]>(() =>
    this.stores().map((store) => ({ value: store.id, label: store.name })),
  );

  constructor() {
    effect(() => {
      if (this.isOpen()) this.selected.set(this.currentStoreId());
    });
  }

  confirm(): void {
    const store_id = this.selected();
    if (store_id !== null) this.save.emit(Number(store_id));
  }

  onClose(): void {
    this.isOpen.set(false);
  }
}
