import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { type Params, RouterLink } from '@angular/router';

import { IconComponent } from '../../../../../../shared/components/icon/icon.component';

/** Control of a setting that is edited in its own screen: «Abrir». */
@Component({
  selector: 'app-setting-link',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, IconComponent],
  template: `
    <a
      class="inline-flex h-10 items-center gap-1 rounded-xl px-3 text-sm font-semibold text-primary-on-tint transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      [routerLink]="route()"
      [queryParams]="queryParams()"
      [fragment]="fragment()"
      [attr.aria-label]="'Abrir ' + name()"
    >
      Abrir
      <app-icon name="chevron-right" [size]="16" />
    </a>
  `,
})
export class SettingLinkComponent {
  readonly route = input.required<string>();
  readonly name = input.required<string>();
  readonly queryParams = input<Params | undefined>();
  readonly fragment = input<string | undefined>();
}
