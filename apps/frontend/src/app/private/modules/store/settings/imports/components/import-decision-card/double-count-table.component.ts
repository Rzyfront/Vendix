import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';

/** One account of `details.leaves`: amounts as text, the credit ones negative. */
export interface ImportDoubleCountLeaf {
  code: string;
  file: string;
  recorded: string;
  loads: string;
  /** Accounts where it is recorded. */
  from: string[];
}

/** The server lists up to these. */
const LEAVES_MAX = 50;

/** «120.000.000 cr»: as the texts of the server write a balance. */
export function importSidedAmount(value: string): string {
  const [whole, cents = ''] = value.replace('-', '').split('.');
  const tail = cents.replace(/0+$/, '');
  if (/^0*$/.test(whole) && !tail) return '0';
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.')}${tail ? `,${tail}` : ''} ${value.startsWith('-') ? 'cr' : 'db'}`;
}

/** What each account brings, has and loads if what is recorded is taken out (ODD §6.5, §14.5). */
@Component({
  selector: 'app-import-double-count-table',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <div class="overflow-x-auto rounded-xl border border-border" tabindex="0" role="region" [attr.aria-label]="copy.caption">
      <table class="w-full text-left text-xs text-text-primary">
        <caption class="sr-only">
          {{ copy.caption }}
        </caption>
        <thead class="text-text-secondary">
          <tr>
            <th scope="col" class="p-2 font-semibold">{{ copy.account }}</th>
            <th scope="col" class="p-2 text-right font-semibold">{{ copy.file }}</th>
            <th scope="col" class="p-2 text-right font-semibold">{{ copy.recorded }}</th>
            <th scope="col" class="p-2 text-right font-semibold">{{ copy.loads }}</th>
          </tr>
        </thead>
        <tbody>
          @for (row of rows(); track row.code) {
            <tr class="border-t border-border" [attr.data-leaf]="row.code">
              <th scope="row" class="p-2 font-semibold">{{ row.code }}</th>
              <td class="whitespace-nowrap p-2 text-right">{{ row.file }}</td>
              <td class="p-2 text-right">
                <span class="whitespace-nowrap">{{ row.recorded }}</span>
                @if (row.from) {
                  <span class="block text-text-secondary">{{ row.from }}</span>
                }
              </td>
              <td class="whitespace-nowrap p-2 text-right font-semibold">{{ row.loads }}</td>
            </tr>
          }
        </tbody>
      </table>
    </div>
    @if (rows().length >= max) {
      <p class="mt-1 text-xs text-text-secondary">{{ copy.first(max) }}</p>
    }
  `,
})
export class ImportDoubleCountTableComponent {
  readonly leaves = input.required<readonly ImportDoubleCountLeaf[]>();
  readonly copy = IMPORT_REVIEW_COPY.doubleCount;
  readonly max = LEAVES_MAX;

  readonly rows = computed(() =>
    this.leaves().map((leaf) => {
      const others = leaf.from.filter((code) => code !== leaf.code);
      return {
        code: leaf.code,
        file: importSidedAmount(leaf.file),
        recorded: importSidedAmount(leaf.recorded),
        loads: importSidedAmount(leaf.loads),
        from: others.length > 0 ? this.copy.from(others) : '',
      };
    }),
  );
}
