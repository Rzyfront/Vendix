import { ChangeDetectionStrategy, Component, input, model } from '@angular/core';
import { IconComponent } from '../../../../../../../shared/components';

let nextGroupId = 0;

/**
 * One collapsible section of the profile data panel: tinted icon, title,
 * optional actions (`[slot=actions]`) and chevron. Borderless (QUI-1250): the
 * panel is the card and a top hairline separates the sections. The body is
 * projected and stays in the DOM (hidden) while collapsed, so inner state is
 * not lost.
 */
@Component({
  selector: 'app-customer-profile-side-group',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <section class="border-t border-border">
      <div class="flex items-center gap-1 pr-2">
        <button
          type="button"
          class="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left"
          [attr.aria-expanded]="expanded()"
          [attr.aria-controls]="bodyId"
          (click)="expanded.set(!expanded())"
        >
          <span
            class="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary"
            aria-hidden="true"
          >
            <app-icon [name]="icon()" [size]="12"></app-icon>
          </span>
          <span class="min-w-0 flex-1 truncate text-sm font-semibold text-text-primary">{{ title() }}</span>
          <app-icon
            name="chevron-down"
            [size]="16"
            class="shrink-0 text-text-secondary transition-transform"
            [class.rotate-180]="expanded()"
          ></app-icon>
        </button>
        <div class="flex shrink-0 items-center gap-1">
          <ng-content select="[slot=actions]"></ng-content>
        </div>
      </div>
      <div [id]="bodyId" class="px-3 pb-3 pt-0" [class.hidden]="!expanded()">
        <ng-content></ng-content>
      </div>
    </section>
  `,
})
export class CustomerProfileSideGroupComponent {
  readonly title = input.required<string>();
  readonly icon = input.required<string>();
  readonly expanded = model(true);

  protected readonly bodyId = `profile-side-group-${nextGroupId++}`;
}
