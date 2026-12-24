import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import { map } from 'rxjs';

/** Query param that names the setting to show, e.g. `?ajuste=registrar-propinas`. */
export const SETTING_QUERY_PARAM = 'ajuste';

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
      class="flex min-h-16 justify-between rounded-2xl px-4 py-3 transition-colors"
      [class]="wide() ? 'flex-col gap-2 md:flex-row md:items-center md:gap-4' : 'items-center gap-4'"
      [class.bg-primary/10]="highlighted()"
      [attr.data-highlighted]="highlighted() || null"
    >
      <div class="min-w-0 flex-1">
        <p class="text-sm font-semibold text-text-primary" [id]="settingId() + '-nombre'">{{ name() }}</p>
        @if (hint()) {
          <p class="text-xs text-text-secondary">{{ hint() }}</p>
        }
      </div>
      <div class="flex shrink-0 items-center justify-end" [class]="wide() ? 'w-full md:w-80' : ''"><ng-content /></div>
    </div>
  `,
})
export class SettingRowComponent {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly settingId = input.required<string>();
  readonly name = input.required<string>();
  readonly hint = input('');
  /** For a control that needs room: a text or a list. Below the name on a phone. */
  readonly wide = input(false);

  private readonly requested = toSignal(
    inject(ActivatedRoute).queryParamMap.pipe(map((params) => params.get(SETTING_QUERY_PARAM))),
    { initialValue: null },
  );
  protected readonly highlighted = computed(() => this.requested() === this.settingId());

  constructor() {
    effect(() => {
      if (this.highlighted()) this.host.nativeElement.scrollIntoView({ block: 'center' });
    });
  }
}
