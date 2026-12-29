import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';

/** The amounts of `opening_includes_advances` (ODD §18.6.1), as the server sends them. */
export interface ImportAdvances {
  balance: number;
  wallets: number;
  layaway: number;
  total: number;
  difference: number;
}

/** «$50.000,5» → «$50.000,50»; what is short goes with its sign. */
const money = (value: number): string => {
  const amount = Math.abs(value).toLocaleString('es-CO', { minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 });
  return `${value < 0 ? '-' : ''}$${amount}`;
};

/** What the balance brings in the account against what this import does: balances, layaway plans, sum and difference. */
@Component({
  selector: 'app-import-advances-table',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <dl class="rounded-xl border border-border text-xs text-text-primary" [attr.aria-label]="copy.caption">
      @for (row of rows(); track row.key) {
        <div
          class="flex items-baseline justify-between gap-3 px-3 py-2"
          [class.border-t]="!$first"
          [class.border-border]="!$first"
          [class.font-semibold]="row.strong"
          [attr.data-row]="row.key"
        >
          <dt class="min-w-0" [class.text-text-secondary]="!row.strong">{{ row.label }}</dt>
          <dd class="whitespace-nowrap text-right">{{ row.amount }}</dd>
        </div>
      }
    </dl>
  `,
})
export class ImportAdvancesTableComponent {
  readonly advances = input.required<ImportAdvances>();
  readonly copy = IMPORT_REVIEW_COPY.advances;

  readonly rows = computed(() => {
    const { balance, wallets, layaway, total, difference } = this.advances();
    return [
      { key: 'balance', label: this.copy.balance, amount: money(balance), strong: false },
      { key: 'wallets', label: this.copy.wallets, amount: money(wallets), strong: false },
      { key: 'layaway', label: this.copy.layaway, amount: money(layaway), strong: false },
      { key: 'total', label: this.copy.total, amount: money(total), strong: true },
      { key: 'difference', label: this.copy.difference, amount: money(difference), strong: true },
    ];
  });
}
