import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  type TemplateRef,
  computed,
  effect,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import type { ImportReviewField } from '../../services/review.api';
import { ImportFieldInputComponent } from './import-field-input.component';
import type { ImportCellsEdit, ImportEditorRow } from './table-editor-model';

/** «Corregir» on a phone: the whole row as a form (ODD §14.4 «Tabla»). */
@Component({
  selector: 'app-import-row-form',
  standalone: true,
  imports: [ButtonComponent, ImportFieldInputComponent, ModalComponent, NgTemplateOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      size="md"
      [fullScreenOnMobile]="true"
      [title]="copy.fixRow(row()?.name ?? '')"
    >
      <form class="flex flex-col gap-3" (submit)="save($event)">
        @if (isOpen()) {
          <ng-container [ngTemplateOutlet]="photo()" />
        }
        @for (cell of row()?.cells ?? []; track row()?.row?.row_ref + cell.column.ref) {
          <app-import-field-input
            [field]="fieldOf(cell.column.field)"
            [label]="cell.column.label"
            [helper]="cell.doubt ?? cell.note ?? ''"
            [error]="cell.error ?? ''"
            [readOnly]="readOnly()"
            [value]="values()[cell.column.ref] ?? cell.value"
            (valueChange)="set(cell.column.ref, $event)"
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
  /** Data of the module: each one brings its control. */
  readonly fields = input<readonly ImportReviewField[]>([]);
  readonly photo = input<TemplateRef<unknown> | null>(null);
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

  fieldOf(key: string | null): ImportReviewField | null {
    return this.fields().find((field) => field.key === key) ?? null;
  }

  set(column: string, value: string): void {
    this.values.update((values) => ({ ...values, [column]: value }));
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
