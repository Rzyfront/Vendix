import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { BadgeComponent, type BadgeVariant } from '../../../../../../shared/components/badge/badge.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { DropdownComponent } from '../../../../../../shared/components/dropdown/dropdown.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';

export interface TemplateCardBadge {
  label: string;
  variant: BadgeVariant;
}

export interface TemplateCardAction {
  id: string;
  label: string;
  icon: string;
  danger?: boolean;
}

/**
 * QUI-1199 (S5) · One template in the card grid of the three tabs: a
 * thumbnail (projected with `cardThumbnail`), name, context, state badges,
 * a primary action and the rest in a «Más acciones» menu. Presentational:
 * the page decides which actions a template has and runs them.
 */
@Component({
  selector: 'app-template-card',
  standalone: true,
  imports: [BadgeComponent, ButtonComponent, DropdownComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <article
      class="group flex h-full flex-col rounded-2xl border border-border bg-surface shadow-sm transition hover:border-primary/40 hover:shadow-md"
      [attr.data-testid]="'template-card-' + cardId()"
    >
      <!-- The thumbnail may hold a frame: the click area sits beside it, never
           around it. It is a pointer shortcut to the primary action; keyboard
           and screen readers use the explicit button of the footer. -->
      <div class="relative h-36 w-full overflow-hidden rounded-t-2xl border-b border-border bg-surface-secondary">
        <ng-content select="[cardThumbnail]" />
        <button
          type="button"
          tabindex="-1"
          aria-hidden="true"
          class="absolute inset-0 h-full w-full cursor-pointer rounded-t-2xl focus:outline-none"
          data-testid="template-card-open"
          (click)="opened.emit()"
        ></button>
      </div>

      <div class="flex flex-1 flex-col gap-2 p-3">
        <div class="flex items-start gap-2">
          <div class="min-w-0 flex-1">
            <h3 class="truncate text-sm font-semibold text-text-primary" [title]="title()">
              {{ title() }}
            </h3>
            @if (subtitle()) {
              <p class="truncate text-xs text-text-secondary" [title]="subtitle()">{{ subtitle() }}</p>
            }
          </div>

          @if (menuActions().length) {
            <app-dropdown #menu align="right">
              <!-- The trigger is the dropdown's real <button>: its name comes from this text. -->
              <span dropdown-trigger class="inline-flex items-center">
                <app-icon name="more-horizontal" [size]="16" aria-hidden="true" />
                <span class="sr-only">Más acciones de {{ title() }}</span>
              </span>
              @for (action of menuActions(); track action.id) {
                <button
                  dropdown-item
                  type="button"
                  role="menuitem"
                  class="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-surface-secondary"
                  [class.text-error]="action.danger"
                  [class.text-text-primary]="!action.danger"
                  [attr.data-testid]="'template-action-' + action.id"
                  (click)="actionClicked.emit(action.id); menu.close()"
                >
                  <app-icon [name]="action.icon" [size]="15" />
                  {{ action.label }}
                </button>
              }
            </app-dropdown>
          }
        </div>

        @if (badges().length) {
          <div class="flex flex-wrap gap-1">
            @for (badge of badges(); track badge.label) {
              <app-badge [variant]="badge.variant" size="xs">{{ badge.label }}</app-badge>
            }
          </div>
        }

        @if (note()) {
          <p class="line-clamp-2 text-xs text-text-secondary" [title]="note()">{{ note() }}</p>
        }

        <div class="mt-auto flex items-center justify-between gap-2 border-t border-border/60 pt-2">
          <span class="min-w-0 truncate text-[11px] text-text-secondary" [title]="footer()">{{ footer() }}</span>
          @if (primaryAction(); as primary) {
            <app-button
              size="sm"
              variant="outline"
              customClasses="shrink-0 !rounded-xl"
              [ariaLabel]="primary.label + ': ' + title()"
              (clicked)="actionClicked.emit(primary.id)"
            >
              <app-icon slot="icon" [name]="primary.icon" [size]="14" />
              {{ primary.label }}
            </app-button>
          }
        </div>
      </div>
    </article>
  `,
})
export class TemplateCardComponent {
  /** Stable id for tests and anchors (the template ref). */
  readonly cardId = input.required<string>();
  readonly title = input.required<string>();
  readonly subtitle = input('');
  readonly note = input('');
  readonly footer = input('');
  readonly badges = input<TemplateCardBadge[]>([]);
  readonly primaryAction = input<TemplateCardAction | null>(null);
  readonly menuActions = input<TemplateCardAction[]>([]);

  /** Thumbnail click: the page runs the primary action. */
  readonly opened = output<void>();
  readonly actionClicked = output<string>();
}
