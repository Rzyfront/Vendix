import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, type TemplateRef, computed, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import type { ImportTargetKey } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import type { ImportReviewField, ImportReviewRow } from '../../services/review.api';

/** Page of the record a row matched, by module. */
const RECORD_ROUTES: Partial<Record<ImportTargetKey, (id: number) => string>> = {
  products: (id) => `/admin/products/edit/${id}`,
  customers: (id) => `/admin/customers/${id}`,
  suppliers: (id) => `/admin/inventory/suppliers/${id}`,
  // Stock of a product the store already had: the match is that product.
  inventory_adjustments: (id) => `/admin/products/edit/${id}`,
};

/**
 * Why a row counts as repeated (ODD §18.4.1, §14.9): what matched, the record
 * it matched and what the file brings different. A customer of another store
 * of the organization says only that: no name, no values, no link.
 *
 * «Qué hacer» is a fixed text in the basic delivery; `choice` takes its place
 * when the person can choose (u6-18).
 */
@Component({
  selector: 'app-import-existing-match',
  standalone: true,
  imports: [IconComponent, NgTemplateOutlet, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (reason(); as why) {
      <div class="flex flex-col gap-1 text-xs text-text-secondary">
        <p class="text-text-primary" data-testid="match-reason">{{ why }}</p>
        @if (link(); as target) {
          <a
            class="inline-flex w-fit items-center gap-1 rounded-md font-semibold text-primary-on-tint underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
            target="_blank"
            rel="noopener"
            [routerLink]="target.route"
            [attr.tabindex]="linkTabindex()"
          >
            {{ target.label }}
            <span class="sr-only">, {{ copy.openHint }}</span>
            <app-icon name="external-link" [size]="12" aria-hidden="true" />
          </a>
        }
        @if (known()) {
          @if (changes().length > 0) {
            <div data-testid="match-changes">
              <p>{{ copy.changesTitle }}</p>
              <ul>
                @for (change of changes(); track change.field) {
                  <li>
                    <span class="font-semibold">{{ change.label }}: </span>
                    <span class="sr-only">{{ copy.beforeLabel }} </span>
                    <span class="line-through">{{ change.before }}</span>
                    <span aria-hidden="true"> → </span>
                    <span class="sr-only">, {{ copy.afterLabel }} </span>
                    <span class="text-text-primary">{{ change.after }}</span>
                  </li>
                }
              </ul>
            </div>
          } @else if (compared()) {
            <p data-testid="match-changes">{{ copy.noChanges }}</p>
          }
          @if (choice(); as template) {
            <ng-container [ngTemplateOutlet]="template" [ngTemplateOutletContext]="{ $implicit: row() }" />
          } @else {
            <p data-testid="match-choice">{{ copy.keep }}</p>
          }
        }
      </div>
    }
  `,
})
export class ImportExistingMatchComponent {
  readonly row = input.required<ImportReviewRow>();
  readonly target = input.required<ImportTargetKey | null>();
  readonly fields = input<readonly ImportReviewField[]>([]);
  /** What the person chooses for this row, instead of the fixed text. */
  readonly choice = input<TemplateRef<{ $implicit: ImportReviewRow }> | null>(null);
  /** Inside the grid the link is reached with the arrows. */
  readonly linkTabindex = input<number | null>(null);

  readonly copy = IMPORT_REVIEW_COPY.match;

  /** Only a repeated row: without `by`, the match is the record an update changes. */
  private readonly match = computed(() => {
    const { match } = this.row();
    return match?.by || match?.other_store ? match : null;
  });

  readonly reason = computed<string | null>(() => {
    const match = this.match();
    if (!match) return null;
    if (match.other_store) return this.copy.otherStore;
    if (match.by === 'name' && match.label && !match.same_file_row) return this.copy.possible(match.label);
    // The server says it whole: what matched, the archived record, the other row of the file.
    const said = this.row().issues.find((issue) => /^(Ya existe|Posible repetido)/.test(issue.message))?.message;
    if (said) return said;
    return this.copy.exists(this.copy.by[match.by ?? 'name'], match.value ?? '');
  });

  /** A record of this store: it has a page and something to compare with. */
  readonly known = computed(() => {
    const match = this.match();
    return !!match && !match.other_store && !match.same_file_row;
  });

  readonly link = computed(() => {
    const match = this.match();
    const target = this.target();
    const id = match?.existing_id ?? match?.id;
    const route = target && RECORD_ROUTES[target];
    if (!this.known() || !route || id === undefined) return null;
    return { route: route(id), label: match?.label ? this.copy.open(match.label) : this.copy.openRecord };
  });

  readonly compared = computed(() => this.row().changes !== undefined);

  readonly changes = computed(() =>
    (this.row().changes ?? []).map((change) => ({
      field: change.field,
      label: this.fields().find((field) => field.key === change.field)?.label ?? change.field,
      before: change.before || this.copy.empty,
      after: change.after || this.copy.empty,
    })),
  );
}
