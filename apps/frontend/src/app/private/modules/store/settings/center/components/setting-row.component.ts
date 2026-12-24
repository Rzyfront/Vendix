import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterRenderEffect,
  computed,
  inject,
  input,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import { map, of } from 'rxjs';

import { SETTING_QUERY_PARAM } from '../settings-link';

/**
 * One setting: name, one short line and its control on the right. The control
 * is projected; give it `[attr.aria-labelledby]="settingId + '-nombre'"`.
 * A link with `?ajuste=<settingId>` scrolls to the row and tints it.
 */
@Component({
  selector: 'app-setting-row',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <div
      class="flex min-h-16 justify-between px-4 py-3 transition-colors"
      [class]="rowClass()"
      [class.bg-primary/10]="highlighted()"
      [class.rounded-2xl]="highlighted()"
      [attr.data-highlighted]="highlighted() || null"
    >
      <div class="min-w-0 flex-1">
        <p class="text-sm font-semibold text-text-primary" [id]="settingId() + '-nombre'">{{ name() }}</p>
        @if (hint()) {
          <p class="text-xs text-text-secondary">{{ hint() }}</p>
        }
        @if (warning()) {
          <p class="text-xs font-medium text-warning" role="status">{{ warning() }}</p>
        }
      </div>
      <div class="flex shrink-0 items-center" [class]="controlClass()"><ng-content /></div>
    </div>
  `,
})
export class SettingRowComponent {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly settingId = input.required<string>();
  readonly name = input.required<string>();
  readonly hint = input('');
  /** What the person must know before using it now; empty = nothing to say. */
  readonly warning = input('');
  /** Setting of the catalog this row belongs to, when that setting has several rows. */
  readonly entry = input('');
  /**
   * Where the control goes: `inline` on the right (switches); `field` on the
   * right, under the name on a phone (text fields and lists); `stacked`
   * always under the name (several options in sight).
   */
  readonly layout = input<'inline' | 'field' | 'stacked'>('inline');

  protected readonly rowClass = computed(
    () =>
      ({
        inline: 'items-center gap-4',
        field: 'flex-col gap-2 sm:flex-row sm:items-center sm:gap-4',
        stacked: 'flex-col gap-2',
      })[this.layout()],
  );
  protected readonly controlClass = computed(
    () => ({ inline: 'justify-end', field: 'w-full sm:w-64', stacked: '' })[this.layout()],
  );

  private readonly requested = toSignal(
    inject(ActivatedRoute, { optional: true })?.queryParamMap.pipe(
      map((params) => params.get(SETTING_QUERY_PARAM)),
    ) ?? of(null),
    { initialValue: null },
  );
  protected readonly highlighted = computed(() => {
    const requested = this.requested();
    return requested !== null && (requested === this.settingId() || requested === this.entry());
  });

  constructor() {
    // After the page is painted, so every row of the setting is already marked.
    afterRenderEffect(() => {
      if (!this.highlighted()) return;
      const row = this.host.nativeElement;
      // Of several rows of the same setting, the first one leads.
      const first = row.ownerDocument.querySelector('[data-highlighted]');
      if (first && row.contains(first)) row.scrollIntoView({ block: 'center' });
    });
  }
}
