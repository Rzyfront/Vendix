import { Component, computed, effect, input, output, signal, untracked } from '@angular/core';

import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
  SelectorComponent,
  SelectorOption,
} from '../../../../../../../shared/components/index';

/** Store the import is opened in: the importer lives in the store panel (SP33). */
export interface ImportStoreChoice {
  slug: string;
  name: string;
}

/**
 * «Importar» of the organization adjustments (ODD §14.2, SP33): asks which
 * store opens the importer. The file may adjust warehouses of any store.
 */
@Component({
  selector: 'app-import-store-picker-modal',
  standalone: true,
  imports: [ButtonComponent, IconComponent, ModalComponent, SelectorComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      title="¿Desde qué tienda importas?"
      subtitle="Pasarás al panel de esa tienda y la importación quedará en su historial."
      size="sm"
    >
      <div class="flex flex-col gap-3">
        <app-selector
          label="Tienda"
          placeholder="Elige una tienda"
          helpText="El archivo puede ajustar bodegas de cualquier tienda de la organización y la bodega central."
          [options]="options()"
          [value]="chosen()"
          [searchable]="stores().length > 8"
          [errorText]="missing() ? 'Elige una tienda para continuar' : ''"
          (valueChange)="choose($event)"
        />
      </div>

      <div slot="footer" class="flex flex-wrap justify-end gap-2">
        <app-button variant="outline" size="md" (clicked)="isOpenChange.emit(false)">Cancelar</app-button>
        <app-button variant="primary" size="md" [loading]="opening()" (clicked)="confirm()">
          <app-icon slot="icon" name="upload-cloud" [size]="16" aria-hidden="true" />
          Abrir el importador
        </app-button>
      </div>
    </app-modal>
  `,
})
export class ImportStorePickerModalComponent {
  readonly isOpen = input(false);
  readonly stores = input<readonly ImportStoreChoice[]>([]);
  /** The panel is moving to the chosen store. */
  readonly opening = input(false);

  readonly isOpenChange = output<boolean>();
  readonly picked = output<string>();

  protected readonly chosen = signal<string | null>(null);
  protected readonly missing = signal(false);
  protected readonly options = computed<SelectorOption[]>(() =>
    this.stores().map((store) => ({ value: store.slug, label: store.name })),
  );

  constructor() {
    // Every visit starts clean; a single store needs no choice.
    effect(() => {
      if (!this.isOpen()) return;
      untracked(() => {
        const stores = this.stores();
        this.chosen.set(stores.length === 1 ? stores[0].slug : null);
        this.missing.set(false);
      });
    });
  }

  protected choose(value: string | number | null): void {
    this.chosen.set(value === null || value === '' ? null : String(value));
    if (this.chosen()) this.missing.set(false);
  }

  protected confirm(): void {
    const slug = this.chosen();
    this.missing.set(!slug);
    if (slug) this.picked.emit(slug);
  }
}
