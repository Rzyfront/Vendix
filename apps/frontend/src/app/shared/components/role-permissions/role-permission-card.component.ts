import { Component, booleanAttribute, input, model } from '@angular/core';

import { IconComponent } from '../icon/icon.component';
import type { IconName } from '../icon/icons.registry';

let nextId = 0;

/**
 * Collapsible card of a group of permissions. Same inputs and slots as the
 * card of the panel modules (`app-module-card`, QUI-1392) in its `permissions`
 * variant, so that one can take its place by changing only the selector.
 */
@Component({
  selector: 'app-role-permission-card',
  standalone: true,
  imports: [IconComponent],
  host: { '[class.is-off]': 'off()' },
  template: `
    <section class="card" [class.is-open]="expanded()">
      <div class="head">
        <button
          type="button"
          class="main"
          [attr.aria-expanded]="expanded()"
          [attr.aria-controls]="expanded() ? bodyId : null"
          (click)="toggle()"
        >
          <span class="tile"><app-icon [name]="icon()" [size]="18" /></span>
          <span class="text">
            <span class="name">{{ label() }}</span>
            <span class="description">
              <span class="pill-inline">{{ pill() }} permisos</span>
              <span class="description-text">{{ description() }}</span>
            </span>
          </span>
          <span class="pill">{{ pill() }}</span>
        </button>

        <div class="control"><ng-content select="[slot=control]" /></div>

        <!-- Same action as the name, for the pointer only: one stop with the keyboard. -->
        <button type="button" class="chevron" tabindex="-1" aria-hidden="true" (click)="toggle()">
          <app-icon name="chevron-down" [size]="17" />
        </button>
      </div>

      @if (expanded()) {
        <div class="body" [id]="bodyId"><ng-content /></div>
      }
    </section>
  `,
  styleUrl: './role-permission-card.component.scss',
})
export class RolePermissionCardComponent {
  readonly label = input.required<string>();
  readonly icon = input.required<IconName>();
  readonly description = input('');
  readonly pill = input('');
  /** Muted look for what is switched off. */
  readonly off = input(false, { transform: booleanAttribute });
  readonly expanded = model(false);

  protected readonly bodyId = `role-permission-card-${nextId++}`;

  protected toggle(): void {
    this.expanded.update((open) => !open);
  }
}
