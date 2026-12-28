import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, output } from '@angular/core';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { ExpandableCardComponent } from '../../../../../../../shared/components/expandable-card/expandable-card.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import {
  type ImportRelationTarget,
  type ImportRelationView,
  isImportTargetKey,
} from '../../../../../../../shared/constants/imports-contract';
import { importThousands } from '../../constants/copy/common';
import { IMPORT_REVIEW_COPY, importRelationLabel } from '../../constants/copy/review';
import { IMPORT_TARGET_ICONS } from '../../constants/import-target-icons';
import type { ImportReviewTable } from '../../services/review.api';
import { IMPORT_WIDE_SCREEN } from '../import-table-editor/table-editor-model';

/** A relation of the server; it may point to something that is not a module (categories, brands). */
export type ImportRelationEdge = Omit<ImportRelationView, 'to_target'> & { to_target: ImportRelationTarget };

/** What the import creates on its own when a row names one that does not exist. */
const CREATED: readonly ImportRelationTarget[] = ['categories', 'brands', 'menus', 'menu_sections', 'membership_plans'];

interface MapNode {
  key: string;
  icon: string;
  label: string;
  count: string;
  errors: number;
  /** Its tab; `null` when the file does not bring it. */
  table_id: string | null;
  created: string | null;
}

/** Tables with a module, and what they point to that no table brings. */
export function importMapNodes(tables: readonly ImportReviewTable[], relations: readonly ImportRelationEdge[]): MapNode[] {
  const copy = IMPORT_REVIEW_COPY.relations;
  const own = tables.flatMap((table): MapNode[] =>
    table.target
      ? [
          {
            key: `table:${table.table_id}`,
            icon: IMPORT_TARGET_ICONS[table.target],
            label: importRelationLabel(table.target),
            count: copy.records(table.counts.total),
            errors: table.counts.error,
            table_id: table.table_id,
            created: null,
          },
        ]
      : [],
  );
  const brought = new Set<ImportRelationTarget | null>(tables.map((table) => table.target));
  const outside = new Map<ImportRelationTarget, ImportRelationEdge[]>();
  for (const relation of relations) {
    if (!brought.has(relation.to_target)) {
      outside.set(relation.to_target, [...(outside.get(relation.to_target) ?? []), relation]);
    }
  }
  return [
    ...own,
    ...[...outside].map(([target, list]): MapNode => {
      const names = [...new Set(list.flatMap((relation) => relation.derived_preview))].slice(0, 3);
      const fresh = list.reduce((sum, relation) => sum + relation.new_count, 0);
      return {
        key: `target:${target}`,
        icon: isImportTargetKey(target) ? IMPORT_TARGET_ICONS[target] : 'layers',
        label: importRelationLabel(target),
        count: copy.counts(
          list.reduce((sum, relation) => sum + relation.matched_count, 0),
          fresh,
        ),
        errors: 0,
        table_id: null,
        created: CREATED.includes(target) && names.length > 0 ? copy.willCreate(names, Math.max(0, fresh - names.length)) : null,
      };
    }),
  ];
}

/**
 * «Lo que encontramos» (ODD §14.4): the modules of the import and how they are
 * related, said with words. It is only painted with two or more.
 */
@Component({
  selector: 'app-import-relations-map',
  standalone: true,
  imports: [ButtonComponent, ExpandableCardComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (shown()) {
      <section class="flex flex-col gap-2" [attr.aria-label]="title()">
        <app-expandable-card [(expanded)]="expanded">
          <span slot="header" class="text-sm font-semibold text-text-primary">
            {{ title() }}
            <span class="font-normal text-text-secondary"> · {{ linksOnly() ? copy.linksSummary(relations().length) : copy.summary(nodes().length) }}</span>
          </span>
          <div class="flex flex-col gap-3 p-4">
            @if (listed().length > 0) {
            <div role="list" class="flex flex-wrap gap-2">
              @for (node of listed(); track node.key) {
                <div role="listitem" class="min-w-0 max-w-full" [attr.data-node]="node.key">
                  @if (node.table_id; as tableId) {
                    <button
                      type="button"
                      class="flex min-h-8 max-w-full flex-wrap items-center gap-1.5 rounded-xl border border-border bg-surface px-3 py-2 text-left text-xs text-text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                      (click)="openTable.emit(tableId)"
                    >
                      <app-icon [name]="node.icon" [size]="14" aria-hidden="true" />
                      <span class="font-semibold">{{ node.label }}</span>
                      <span class="text-text-secondary">{{ node.count }}</span>
                      @if (node.errors > 0) {
                        <span class="inline-flex items-center gap-1 text-error">
                          <app-icon name="alert-circle" [size]="12" aria-hidden="true" />
                          <span class="sr-only">{{ copy.withErrors(node.errors) }}</span><span aria-hidden="true">{{ thousands(node.errors) }}</span>
                        </span>
                      }
                    </button>
                  } @else {
                    <div
                      class="flex max-w-full flex-col gap-0.5 rounded-xl border border-dashed border-border bg-surface px-3 py-2 text-xs text-text-primary"
                    >
                      <span class="flex flex-wrap items-center gap-1.5">
                        <app-icon [name]="node.icon" [size]="14" aria-hidden="true" />
                        <span class="font-semibold">{{ node.label }}</span>
                        <span class="text-text-secondary">{{ node.count }}</span>
                      </span>
                      @if (node.created) {
                        <span class="break-words text-text-secondary">{{ node.created }}</span>
                      }
                    </div>
                  }
                </div>
              }
            </div>
            }
            @if (edges().length > 0) {
              <ul class="flex flex-col gap-1">
                @for (edge of edges(); track edge.key) {
                  <li class="flex flex-wrap items-center gap-x-2 text-xs text-text-primary" [attr.data-edge]="edge.key">
                    <span>{{ edge.from }}</span>
                    <app-icon name="arrow-right" [size]="12" class="text-text-secondary" aria-hidden="true" />
                    <span>{{ edge.to }}</span>
                    <span class="text-text-secondary">{{ edge.counts }}</span>
                  </li>
                }
              </ul>
            }
            @if (!readOnly()) {
              <div>
                <app-button variant="outline" size="sm" (clicked)="relate.emit()">
                  <app-icon slot="icon" name="link" [size]="14" />
                  {{ copy.relate }}
                </app-button>
              </div>
            }
          </div>
        </app-expandable-card>
      </section>
    }
  `,
})
export class ImportRelationsMapComponent {
  private readonly wide = inject(IMPORT_WIDE_SCREEN);

  /** Tables that load, in the order of their tabs. */
  readonly tables = input.required<readonly ImportReviewTable[]>();
  readonly relations = input<readonly ImportRelationEdge[]>([]);
  readonly readOnly = input(false);
  /** The modules of the file are already on screen: only how they are related. */
  readonly linksOnly = input(false);
  readonly openTable = output<string>();
  /** «Relacionar con…». */
  readonly relate = output<void>();

  readonly copy = IMPORT_REVIEW_COPY.relations;
  readonly thousands = importThousands;
  /** Closed on a phone, where it would push the decisions down. */
  readonly expanded = linkedSignal(() => this.wide());

  readonly nodes = computed(() => importMapNodes(this.tables(), this.relations()));
  readonly listed = computed(() => (this.linksOnly() ? this.nodes().filter((node) => node.table_id === null) : this.nodes()));
  readonly shown = computed(() => this.nodes().length > 1 && (!this.linksOnly() || this.relations().length > 0 || !this.readOnly()));
  readonly title = computed(() => (this.linksOnly() ? this.copy.linksTitle : this.copy.title));
  readonly edges = computed(() =>
    this.relations().flatMap((relation, index) => {
      const from = this.tables().find((table) => table.table_id === relation.from_table_id)?.target;
      if (!from) return [];
      return [
        {
          key: `${relation.from_table_id}:${relation.to_target}:${index}`,
          from: importRelationLabel(from),
          to: importRelationLabel(relation.to_target),
          counts: this.copy.counts(relation.matched_count, relation.new_count),
        },
      ];
    }),
  );
}
