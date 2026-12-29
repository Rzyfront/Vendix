import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';

import { BadgeComponent } from '../../../../../../../shared/components/badge/badge.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import type { ImportSourceView } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_TARGET_LABELS } from '../../constants/copy/common';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import { IMPORT_TARGET_ICONS } from '../../constants/import-target-icons';
import { importReceivedText, importTableFate, importTableName, importTableRows } from '../../pages/run/review/review-model';
import type { ImportReviewTable } from '../../services/review.api';

type ModuleState = 'ready' | 'errors' | 'waiting';

const STATES: Readonly<Record<ModuleState, { variant: 'success' | 'error' | 'warning'; icon: string }>> = {
  ready: { variant: 'success', icon: 'check' },
  errors: { variant: 'error', icon: 'alert-circle' },
  waiting: { variant: 'warning', icon: 'help-circle' },
};

/**
 * What a file with several modules brings, before any table: one card per
 * module with how much it has and whether something is missing, and apart what
 * is only kept or does not load yet. A card opens its table.
 */
@Component({
  selector: 'app-import-panorama',
  standalone: true,
  imports: [BadgeComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <section aria-labelledby="import-panorama-loads" class="flex flex-col gap-3">
      <h2 id="import-panorama-loads" class="text-sm font-bold text-text-primary">{{ copy.loads }}</h2>
      <ul class="grid gap-2 sm:grid-cols-2 md:gap-3">
        @for (module of modules(); track module.id) {
          <li>
            <button
              type="button"
              class="flex h-full w-full items-center gap-3 rounded-2xl border border-border bg-surface p-3 text-left transition-colors hover:border-primary/25 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
              [attr.data-module]="module.id"
              (click)="openTable.emit(module.id)"
            >
              <span
                class="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary-on-tint"
                aria-hidden="true"
              >
                <app-icon [name]="module.icon" [size]="20" />
              </span>
              <span class="flex min-w-0 flex-1 flex-col">
                <span class="truncate text-sm font-semibold text-text-primary">{{ module.label }}</span>
                @if (module.sheet) {
                  <span class="truncate text-xs text-text-secondary">{{ module.sheet }}</span>
                }
                <span class="text-xs tabular-nums text-text-secondary">{{ module.records }}</span>
              </span>
              <span class="flex shrink-0 flex-col items-end gap-1">
                @for (state of module.states; track state.icon) {
                  <app-badge size="sm" [variant]="state.variant">
                    <span class="inline-flex items-center gap-1 whitespace-nowrap">
                      <app-icon [name]="state.icon" [size]="12" aria-hidden="true" />
                      {{ state.text }}
                    </span>
                  </app-badge>
                }
              </span>
              <app-icon name="chevron-right" [size]="16" class="hidden shrink-0 text-text-secondary sm:block" aria-hidden="true" />
            </button>
          </li>
        }
      </ul>
    </section>

    @if (kept().length > 0) {
      <section aria-labelledby="import-panorama-kept" class="mt-5 flex flex-col gap-3">
        <h2 id="import-panorama-kept" class="text-sm font-bold text-text-primary">{{ copy.kept }}</h2>
        <ul class="grid gap-2 sm:grid-cols-2 md:gap-3">
          @for (table of kept(); track table.id) {
            <li
              class="flex items-start gap-3 rounded-2xl border border-info/25 bg-info/5 p-3"
              [attr.data-kept]="table.id"
            >
              <span
                class="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-info/10 text-info"
                aria-hidden="true"
              >
                <app-icon name="archive" [size]="20" />
              </span>
              <span class="flex min-w-0 flex-1 flex-col">
                <span class="truncate text-sm font-semibold text-text-primary">{{ table.name }}</span>
                <span class="text-xs tabular-nums text-text-secondary">{{ table.records }}</span>
                <span class="text-xs text-text-secondary">{{ table.why }}</span>
              </span>
            </li>
          }
        </ul>
      </section>
    }
  `,
})
export class ImportPanoramaComponent {
  /** What loads, in the order it loads. */
  readonly tables = input.required<readonly ImportReviewTable[]>();
  /** What the file brings and stays out of the load. */
  readonly left = input<readonly ImportReviewTable[]>([]);
  readonly sources = input<readonly ImportSourceView[]>([]);
  /** Tables with something that keeps them from loading. */
  readonly waiting = input<ReadonlySet<string>>(new Set<string>());
  readonly openTable = output<string>();

  readonly copy = IMPORT_REVIEW_COPY.panorama;

  readonly modules = computed(() => {
    const tables = this.tables();
    return tables.map((table) => {
      const name = importTableName(table, this.sources());
      // Two sheets of the same module are told apart by their name.
      const repeated = tables.filter((other) => other.target === table.target).length > 1;
      const states: { state: ModuleState; text: string }[] = [
        ...(!table.target || this.waiting().has(table.table_id) ? [{ state: 'waiting' as const, text: this.copy.toAnswer }] : []),
        ...(table.counts.error > 0 ? [{ state: 'errors' as const, text: this.copy.toFix(table.counts.error) }] : []),
      ];
      if (states.length === 0) states.push({ state: 'ready', text: this.copy.ready });
      return {
        id: table.table_id,
        icon: table.target ? IMPORT_TARGET_ICONS[table.target] : 'help-circle',
        label: table.target ? IMPORT_TARGET_LABELS[table.target] : name,
        sheet: table.target && repeated ? name : null,
        records: this.copy.records(importTableRows(table)),
        states: states.map(({ state, text }) => ({ ...STATES[state], text })),
      };
    });
  });

  readonly kept = computed(() =>
    this.left().map((table) => ({
      id: table.table_id,
      name: importTableName(table, this.sources()),
      records: this.copy.records(importTableRows(table)),
      why: table.received_document ? importReceivedText(table.received_document) : importTableFate(table),
    })),
  );
}
