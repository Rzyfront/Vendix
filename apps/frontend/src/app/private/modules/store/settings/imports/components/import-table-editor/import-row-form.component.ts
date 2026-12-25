import { ChangeDetectionStrategy, Component, computed, effect, input, model, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import type { ImportCellsEdit, ImportEditorRow } from './table-editor-model';

/** «Corregir» on a phone: the whole row as a form (ODD §14.4 «Tabla»). */
@Component({
  selector: 'app-import-row-form',
  standalone: true,
  imports: [ButtonComponent, FormsModule, InputComponent, ModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      size="md"
      [fullScreenOnMobile]="true"
      [title]="copy.fixRow(row()?.name ?? '')"
    >
      <form class="flex flex-col gap-3" (submit)="save($event)">
        @for (cell of row()?.cells ?? []; track cell.column.ref) {
          <app-input
            [label]="cell.column.label"
            [name]="cell.column.ref"
            [helperText]="cell.note ?? ''"
            [error]="cell.error ?? undefined"
            [readonly]="readOnly()"
            [ngModel]="values()[cell.column.ref] ?? cell.value"
            [ngModelOptions]="{ standalone: true }"
            (ngModelChange)="set(cell.column.ref, $event)"
          />
        }
        <button type="submit" class="hidden" tabindex="-1" aria-hidden="true"></button>
      </form>
      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="ghost" size="sm" (clicked)="isOpen.set(false)">{{ copy.cancel }}</app-button>
        @if (!readOnly()) {
          <app-button variant="outline" size="sm" (clicked)="save()">{{ copy.saveRow }}</app-button>
        }
      </div>
    </app-modal>
  `,
})
export class ImportRowFormComponent {
  readonly isOpen = model(false);
  readonly row = input.required<ImportEditorRow | null>();
  readonly readOnly = input(false);
  readonly edited = output<ImportCellsEdit>();

  readonly copy = IMPORT_REVIEW_COPY;
  readonly values = signal<Readonly<Record<string, string>>>({});
  private readonly rowRef = computed(() => (this.isOpen() ? (this.row()?.row.row_ref ?? null) : null));

  constructor() {
    effect(() => {
      this.rowRef();
      untracked(() => this.values.set({}));
    });
  }

  set(column: string, value: string | number | null): void {
    this.values.update((values) => ({ ...values, [column]: String(value ?? '') }));
  }

  save(event?: Event): void {
    event?.preventDefault();
    const row = this.row();
    if (!row || this.readOnly()) return;
    const cells = Object.fromEntries(
      Object.entries(this.values()).filter(
        ([ref, value]) => value !== row.cells.find((cell) => cell.column.ref === ref)?.value,
      ),
    );
    this.isOpen.set(false);
    if (Object.keys(cells).length > 0) this.edited.emit({ row: row.row, cells });
  }
}
