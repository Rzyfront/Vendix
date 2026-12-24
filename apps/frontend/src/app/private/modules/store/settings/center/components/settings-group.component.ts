import { ChangeDetectionStrategy, Component, input } from '@angular/core';

/** Card of related settings: a title and its `app-setting-row` children. */
@Component({
  selector: 'app-settings-group',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <section class="overflow-hidden rounded-2xl border border-border bg-surface" [attr.aria-label]="label()">
      @if (titled()) {
        <h2 class="border-b border-border px-4 py-3 text-sm font-bold text-text-primary">{{ label() }}</h2>
      }
      <div class="divide-y divide-border"><ng-content /></div>
    </section>
  `,
})
export class SettingsGroupComponent {
  readonly label = input.required<string>();
  /** Off when the only row already says the title. */
  readonly titled = input(true);
}
