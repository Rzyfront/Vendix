import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';

import { AlertBannerComponent } from '../../../../../../../../shared/components/alert-banner/alert-banner.component';
import { ImportRunStore } from '../../../state/import-run.store';

const STOCK_NOTICES: ReadonlySet<string> = new Set([
  'imports.notice.initial_stock_missing',
  'imports.notice.initial_stock_waiting',
  // Found while loading: the review could not know it (u5-51).
  'imports.notice.initial_stock_elsewhere',
]);

/** Inventory missing in the books after a load or an undo, still waiting to count, or in another account: the server writes the text (u5-33). */
@Component({
  selector: 'app-import-stock-notices',
  standalone: true,
  imports: [AlertBannerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  // No box of its own: without notices it leaves no gap in the page.
  host: { class: 'contents' },
  template: `
    @for (text of texts(); track text) {
      <app-alert-banner tone="token" variant="warning" icon="alert-triangle" data-testid="stock-notice">{{
        text
      }}</app-alert-banner>
    }
  `,
})
export class ApplyStockNoticesComponent {
  private readonly store = inject(ImportRunStore);

  /** Two sheets with the same notice say it once. */
  readonly texts = computed(() => {
    const notices = (this.store.view()?.tables ?? []).flatMap((table) => table.notices ?? []);
    return [...new Set(notices.flatMap(({ key, params }) => (STOCK_NOTICES.has(key) && params?.['message'] ? [params['message']] : [])))];
  });
}
