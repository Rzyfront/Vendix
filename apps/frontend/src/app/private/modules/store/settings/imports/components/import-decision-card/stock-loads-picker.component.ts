import { ChangeDetectionStrategy, Component, computed, input, linkedSignal, output, signal } from '@angular/core';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import { importSidedAmount } from './double-count-table.component';

/** Initial stock loaded together: one import, or one day, of a store (`details.groups`). */
export interface ImportStockLoad {
  key: string;
  label: string;
  store: string;
  from: string;
  to: string;
  count: number;
  /** `null` while this same import has not loaded it. */
  amount: string | null;
  selected: boolean;
  other_store?: true;
  /** Why it cannot be reverted. */
  blocked: { entry_number: string; message: string }[];
}

let pickers = 0;
const day = (iso: string): string => iso.split('-').reverse().join('/');

/**
 * Which initial loads the history of the file replaces (ODD §6.5.1). Choosing
 * others loads nothing: it asks the server how the stock would end.
 */
@Component({
  selector: 'app-import-stock-loads-picker',
  standalone: true,
  imports: [ButtonComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <fieldset class="flex flex-col gap-2 rounded-xl border border-border p-3" [attr.aria-describedby]="missing() ? errorId : null">
      <legend class="px-1 text-xs font-semibold text-text-primary">{{ copy.title }}</legend>
      @for (load of rows(); track load.key) {
        <label class="flex min-h-8 cursor-pointer items-start gap-2 text-sm text-text-primary" [attr.data-load]="load.key">
          <input
            type="checkbox"
            class="mt-1 accent-primary"
            [checked]="picked().includes(load.key)"
            [disabled]="readOnly() || load.blocked.length > 0"
            (change)="toggle(load.key)"
          />
          <span class="min-w-0">
            {{ load.label }}
            <span class="block text-xs text-text-secondary">{{ load.detail }}</span>
            @if (load.other_store) {
              <span class="block text-xs text-text-secondary">{{ copy.otherStore(load.store) }}</span>
            }
            @for (reason of load.blocked; track reason.entry_number) {
              <span class="block text-xs text-warning">{{ reason.message }}</span>
            }
          </span>
        </label>
      }
      @if (missing()) {
        <p class="text-xs text-error" role="alert" [id]="errorId">{{ copy.missing }}</p>
      }
      @if (!readOnly()) {
        <div class="flex flex-wrap items-center justify-between gap-2">
          <p class="text-xs text-text-secondary">{{ copy.hint }}</p>
          <app-button variant="outline" size="sm" [loading]="busy()" (clicked)="send()">{{ copy.see }}</app-button>
        </div>
      }
    </fieldset>
  `,
})
export class ImportStockLoadsPickerComponent {
  readonly loads = input.required<readonly ImportStockLoad[]>();
  /** The ones picked before; empty: the ones the server proposes. */
  readonly before = input<readonly string[]>([]);
  readonly busy = input(false);
  readonly readOnly = input(false);
  readonly errorId = `import-stock-loads-error-${++pickers}`;
  readonly pick = output<string[]>();

  readonly copy = IMPORT_REVIEW_COPY.stockLoads;
  readonly missing = signal(false);
  readonly picked = linkedSignal<string, readonly string[]>({
    source: () => JSON.stringify([this.before(), this.loads().map(({ key, selected, blocked }) => [key, selected, blocked.length])]),
    computation: () =>
      this.loads()
        .filter((load) => load.blocked.length === 0 && (this.before().length > 0 ? this.before().includes(load.key) : load.selected))
        .map((load) => load.key),
  });
  readonly rows = computed(() =>
    this.loads().map((load) => ({
      ...load,
      detail: [
        this.copy.detail(day(load.from), day(load.to), load.count),
        ...(load.amount === null ? [] : [importSidedAmount(load.amount)]),
      ].join(' · '),
    })),
  );

  toggle(key: string): void {
    this.missing.set(false);
    this.picked.update((keys) => (keys.includes(key) ? keys.filter((entry) => entry !== key) : [...keys, key]));
  }

  send(): void {
    if (this.busy() || this.readOnly()) return;
    this.missing.set(this.picked().length === 0);
    if (!this.missing()) this.pick.emit([...this.picked()].sort());
  }
}
