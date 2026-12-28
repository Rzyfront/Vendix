import { ChangeDetectionStrategy, Component, computed, DestroyRef, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import type { Observable } from 'rxjs';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import {
  SelectorComponent,
  type SelectorOption,
} from '../../../../../../../shared/components/selector/selector.component';
import type { ImportRelationTarget } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_REVIEW_COPY, importRelationLabel } from '../../constants/copy/review';
import type { ImportRelationCounts, ImportReviewColumns, ImportReviewTable } from '../../services/review.api';
import type { ImportRelationEdge } from './import-relations-map.component';

/** Asks how many values match a relation that is not saved. */
export type ImportRelationCounter = (
  tableId: string,
  relation: { column: string; to_target: ImportRelationTarget; to_field: string },
) => Observable<ImportRelationCounts>;

export interface ImportRelationChange {
  table_id: string;
  column: string;
  /** `null`: «No relacionar». */
  to_target: ImportRelationTarget | null;
  to_field?: string;
}

/**
 * The card of one relation (ODD §14.4, §14.5): which column of this table
 * points to which data of the other. How many match comes from the server.
 */
@Component({
  selector: 'app-import-relation-modal',
  standalone: true,
  imports: [ButtonComponent, ModalComponent, SelectorComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal [(isOpen)]="isOpen" size="md" [fullScreenOnMobile]="true" [title]="title()">
      @if (isOpen()) {
        <div class="flex flex-col gap-3">
          @if (current().length > 0) {
            <ul class="flex flex-col gap-2" [attr.aria-label]="copy.list">
              @for (relation of current(); track relation.key) {
                <li
                  class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border p-3 text-sm text-text-primary"
                >
                  <span class="min-w-0">
                    {{ relation.name }}
                    <span class="block text-xs text-text-secondary" data-testid="relation-counts">{{ relation.counts }}</span>
                  </span>
                  @if (relation.edge.from_column && !readOnly()) {
                    <app-button variant="outline" size="sm" [ariaLabel]="copy.edit + ': ' + relation.name" (clicked)="edit(relation.edge)">{{
                      change
                    }}</app-button>
                  }
                </li>
              }
            </ul>
          }
          @if (!readOnly()) {
            <app-selector
              size="sm"
              [searchable]="true"
              [label]="copy.column(fromLabel())"
              [placeholder]="choose"
              [options]="columnOptions()"
              [value]="column()"
              [errorText]="missing() && !column() ? copy.missing : ''"
              (valueChange)="column.set(text($event))"
            />
            <app-selector
              size="sm"
              [label]="copy.other"
              [placeholder]="choose"
              [options]="targetOptions()"
              [value]="target()"
              [errorText]="missing() && !target() ? copy.missing : ''"
              (valueChange)="onTarget($event)"
            />
            @if (fieldOptions().length > 0) {
              <app-selector
                size="sm"
                [searchable]="true"
                [label]="copy.field(targetLabel())"
                [placeholder]="choose"
                [options]="fieldOptions()"
                [value]="field()"
                [errorText]="missing() && !field() ? copy.missing : ''"
                (valueChange)="field.set(text($event))"
              />
            }
            <p class="text-xs text-text-secondary" role="status" data-testid="relation-preview">{{ preview() }}</p>
          }
        </div>
      }
      <div slot="footer" class="flex flex-wrap justify-end gap-2">
        @if (related() && !readOnly()) {
          <app-button variant="ghost" size="sm" [loading]="busy()" (clicked)="remove()">{{ copy.none }}</app-button>
        }
        <app-button variant="ghost" size="sm" (clicked)="isOpen.set(false)">{{ cancel }}</app-button>
        @if (!readOnly()) {
          <app-button variant="outline" size="sm" [loading]="busy()" (clicked)="save()">{{ copy.save }}</app-button>
        }
      </div>
    </app-modal>
  `,
})
export class ImportRelationModalComponent {
  private readonly destroyRef = inject(DestroyRef);
  readonly isOpen = model(false);
  readonly table = input.required<ImportReviewTable | null>();
  readonly tables = input<readonly ImportReviewTable[]>([]);
  readonly columns = input<Readonly<Record<string, ImportReviewColumns>>>({});
  readonly relations = input<readonly ImportRelationEdge[]>([]);
  /** The relation to change; `null` for a new one. */
  readonly relation = input<ImportRelationEdge | null>(null);
  readonly busy = input(false);
  readonly readOnly = input(false);
  readonly counter = input<ImportRelationCounter | null>(null);
  readonly saved = output<ImportRelationChange>();

  readonly copy = IMPORT_REVIEW_COPY.relations;
  readonly choose = IMPORT_REVIEW_COPY.movementPlaceholder;
  readonly change = IMPORT_REVIEW_COPY.change;
  readonly cancel = IMPORT_REVIEW_COPY.cancel;
  readonly column = signal<string | null>(null);
  readonly target = signal<string | null>(null);
  readonly field = signal<string | null>(null);
  readonly missing = signal(false);
  /** «18 coinciden · 6 nuevas» of what is chosen, before saving it. */
  readonly preview = signal('');

  private readonly mine = computed(() => this.columns()[this.table()?.table_id ?? ''] ?? null);
  private readonly others = computed(() =>
    this.tables().filter((table) => table.target && table.table_id !== this.table()?.table_id && table.target !== this.table()?.target),
  );
  readonly fromLabel = computed(() => {
    const target = this.table()?.target;
    return target ? importRelationLabel(target) : '';
  });
  readonly targetLabel = computed(() => {
    const target = this.target() as ImportRelationTarget | null;
    return target ? importRelationLabel(target) : '';
  });
  readonly title = computed(() =>
    this.targetLabel() ? this.copy.question(this.fromLabel(), this.targetLabel()) : this.copy.questionOpen(this.fromLabel()),
  );

  readonly current = computed(() =>
    this.relations()
      .filter((relation) => relation.from_table_id === this.table()?.table_id)
      .map((edge, index) => ({
        key: `${edge.to_target}:${edge.to_field}:${index}`,
        edge,
        name: this.copy.relatedTo(importRelationLabel(edge.to_target)),
        counts: this.copy.counts(edge.matched_count, edge.new_count),
      })),
  );
  /** The chosen column already points to something the person can take away. */
  readonly related = computed(
    () => !!this.mine()?.columns.find((column) => column.column === this.column())?.relation,
  );

  readonly columnOptions = computed<SelectorOption[]>(() =>
    (this.mine()?.columns ?? []).map((column, index) => ({
      value: column.column,
      label: column.header || IMPORT_REVIEW_COPY.columnUnnamed(index + 1),
      description: column.samples.slice(0, 2).join(' · ') || undefined,
    })),
  );
  readonly targetOptions = computed<SelectorOption[]>(() => {
    const keys = [
      ...this.others().map((table) => table.target as ImportRelationTarget),
      ...this.current().map(({ edge }) => edge.to_target),
    ];
    return [...new Set(keys)].map((key) => ({ value: key, label: importRelationLabel(key) }));
  });
  readonly fieldOptions = computed<SelectorOption[]>(() => {
    const other = this.others().find((table) => table.target === this.target());
    return (this.columns()[other?.table_id ?? '']?.fields ?? []).map((field) => ({ value: field.key, label: field.label }));
  });

  constructor() {
    effect((onCleanup) => {
      const [table, column, target, field] = [this.table()?.table_id, this.column(), this.target(), this.field()];
      const count = this.isOpen() && !this.readOnly() ? this.counter() : null;
      untracked(() => this.preview.set(''));
      if (!count || !table || !column || !target || !field) return;
      const asking = count(table, { column, to_target: target as ImportRelationTarget, to_field: field })
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: ({ matched_count, new_count }) => this.preview.set(this.copy.counts(matched_count, new_count)),
          // Without the number the relation can still be saved.
          error: () => this.preview.set(''),
        });
      onCleanup(() => asking.unsubscribe());
    });
    effect(() => {
      const open = this.isOpen();
      const relation = this.relation();
      if (!open) return;
      untracked(() => {
        this.missing.set(false);
        if (relation) return this.edit(relation);
        this.column.set(null);
        const options = this.targetOptions();
        this.onTarget(options.length === 1 ? options[0].value : null);
      });
    });
  }

  edit(relation: ImportRelationEdge): void {
    this.column.set(relation.from_column ?? null);
    this.target.set(relation.to_target);
    this.field.set(relation.to_field ?? null);
  }

  onTarget(value: string | number | null): void {
    const target = this.text(value);
    if (target === this.target()) return;
    this.target.set(target);
    this.field.set(this.current().find(({ edge }) => edge.to_target === target)?.edge.to_field ?? null);
  }

  text(value: string | number | null): string | null {
    return value === null || value === '' ? null : String(value);
  }

  save(): void {
    const [table, column, target, field] = [this.table(), this.column(), this.target(), this.field()];
    this.missing.set(!column || !target || !field);
    if (!table || !column || !target || !field || this.busy()) return;
    this.saved.emit({ table_id: table.table_id, column, to_target: target as ImportRelationTarget, to_field: field });
  }

  remove(): void {
    const [table, column] = [this.table(), this.column()];
    if (table && column && !this.busy()) this.saved.emit({ table_id: table.table_id, column, to_target: null });
  }
}
