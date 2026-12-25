import { Component, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import { IconComponent, TooltipComponent } from '../../../../../../shared/components';
import type { StickyHeaderActionButton } from '../../../../../../shared/components';
import type { IconName } from '../../../../../../shared/components/icon/icons.registry';

/** One figure of the header line: «12 abiertas». */
export interface CrmHeaderFigure {
  id: string;
  value: number | string;
  label: string;
  /** It filters the list when pressed. */
  clickable?: boolean;
  /** Its filter is the one applied now. */
  active?: boolean;
  /** Tooltip, and what a screen reader says after the figure. */
  hint?: string;
  /** Not a filter, but its `hint` must also be readable on a phone. */
  explained?: boolean;
}

export interface CrmHeaderConnection {
  label: string;
  live: boolean;
}

/** A view of the screen, as a link. */
export interface CrmHeaderTab {
  id: string;
  label: string;
  shortLabel?: string;
  route: string;
  active: boolean;
}

/** Icon button; `variant: 'primary'` is a filled button with its text. */
export interface CrmHeaderAction extends StickyHeaderActionButton {
  /** Text of the primary button on a narrow pane. */
  shortLabel?: string;
}

/**
 * QUI-1338, QUI-1348 · Low header of the full-screen CRM pages (Bandeja and
 * Pipeline): title, views, figures in one line and actions. One row on a wide
 * pane, two on a narrow one. Content projected into it sits after the title.
 */
@Component({
  selector: 'app-crm-compact-header',
  standalone: true,
  imports: [RouterLink, IconComponent, TooltipComponent],
  template: `
    <!-- «data-ui-dense»: the phone rule that grows every button to 44 px would
         make the rows tall again; here only the touch area grows (styles). -->
    <header
      class="crm-head"
      [class.crm-head--tabless]="!tabs().length"
      [class.max-lg:hidden]="hiddenBelowLg()"
      data-ui-dense
      [attr.data-testid]="testPrefix() + '-header'"
    >
      <div class="crm-head__bar">
        <h1
          class="crm-head__title shrink-0 items-center gap-1.5 text-sm font-bold text-text-primary"
        >
          <app-icon [name]="icon()" [size]="14" class="text-primary"></app-icon>
          {{ title() }}
        </h1>

        @if (tabs().length) {
          <nav class="flex shrink-0 p-0 items-center gap-1" [attr.aria-label]="tabsLabel()">
            @for (tab of tabs(); track tab.id) {
              <a
                class="touch inline-flex h-8 items-center gap-1 whitespace-nowrap rounded-full border px-3 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                [class]="
                  tab.active
                    ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                    : 'border-transparent text-text-secondary hover:bg-primary/5'
                "
                [routerLink]="tab.route"
                [attr.aria-current]="tab.active ? 'page' : null"
                [attr.data-testid]="testPrefix() + '-view-' + tab.id"
              >
                <span class="crm-head__short">{{ tab.shortLabel ?? tab.label }}</span>
                <span class="crm-head__long">{{ tab.label }}</span>
              </a>
            }
          </nav>
        }

        <!-- Controls of the screen that belong next to the title. -->
        <ng-content></ng-content>

        <div class="crm-head__figures flex min-w-0 items-center gap-2">
          <ul
            class="crm-head__scroll flex min-w-0 flex-1 items-center overflow-x-auto whitespace-nowrap text-xs tabular-nums text-text-secondary"
            [class.crm-head__scroll--wrap]="wrapFigures()"
            [attr.aria-label]="'Datos de ' + title()"
            [attr.data-testid]="testPrefix() + '-figures'"
          >
            @for (figure of figures(); track figure.id; let first = $first) {
              <li class="flex shrink-0 items-center" [attr.data-testid]="'figure-' + figure.id">
                @if (wrapFigures()) {
                  <!-- Also before the first one: the line start hides it. -->
                  <span class="crm-head__dot" aria-hidden="true">·</span>
                } @else if (!first) {
                  <span class="px-1" aria-hidden="true">·</span>
                }
                @if (figure.clickable) {
                  <button
                    type="button"
                    class="touch inline-flex h-7 items-center gap-1 rounded-full px-1.5 underline-offset-2 hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
                    [class]="figure.active ? 'bg-primary/10 text-primary-on-tint' : ''"
                    [attr.aria-current]="figure.active ? 'true' : null"
                    [attr.title]="figure.hint || null"
                    (click)="figureClicked.emit(figure.id)"
                  >
                    <span class="font-bold" [class.text-text-primary]="!figure.active">{{ figure.value }}</span>
                    {{ figure.label }}
                    @if (figure.hint) {
                      <span class="sr-only">. {{ figure.hint }}</span>
                    }
                  </button>
                } @else if (figure.explained && figure.hint) {
                  <!-- Focusable, so the explanation also opens with a tap or the keyboard. -->
                  <app-tooltip class="h-full" position="bottom" [content]="figure.hint">
                    <button
                      type="button"
                      class="touch inline-flex h-7 cursor-help items-center gap-1 rounded-full px-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
                    >
                      <span class="font-bold text-text-primary">{{ figure.value }}</span>&ngsp;
                      <span class="underline decoration-dotted underline-offset-2">{{ figure.label }}</span>
                    </button>
                  </app-tooltip>
                } @else {
                  <span
                    class="inline-flex h-7 items-center gap-1 px-1.5"
                    [attr.title]="figure.hint || null"
                  >
                    <span class="font-bold text-text-primary">{{ figure.value }}</span>
                    {{ figure.label }}
                    @if (figure.hint) {
                      <span class="sr-only">. {{ figure.hint }}</span>
                    }
                  </span>
                }
              </li>
            }
          </ul>
          @if (connection(); as state) {
            <span
              class="inline-flex shrink-0 items-center gap-1 text-xs text-text-secondary"
              role="status"
              [attr.data-testid]="testPrefix() + '-connection'"
            >
              <span
                class="h-1.5 w-1.5 rounded-full"
                [class]="state.live ? 'bg-success' : 'bg-warning'"
                aria-hidden="true"
              ></span>
              {{ state.label }}
            </span>
          }
        </div>

        <div class="crm-head__actions flex shrink-0 items-center gap-1">
          @for (action of actions(); track action.id) {
            @if (action.variant === 'primary') {
              <button
                type="button"
                class="touch inline-flex h-8 items-center gap-1 whitespace-nowrap rounded-md bg-primary px-3 text-xs font-semibold text-on-primary hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-50"
                [attr.aria-label]="action.label"
                [attr.title]="action.title || action.label"
                [attr.data-action-id]="action.id"
                [disabled]="action.disabled || action.loading"
                (click)="actionClicked.emit(action.id)"
              >
                <app-icon
                  [name]="action.loading ? 'loader-2' : (action.icon ?? 'plus')"
                  [spin]="!!action.loading"
                  [size]="16"
                ></app-icon>
                <span class="crm-head__short">{{ action.shortLabel ?? action.label }}</span>
                <span class="crm-head__long">{{ action.label }}</span>
              </button>
            } @else {
              <button
                type="button"
                class="touch inline-flex h-8 w-8 items-center justify-center rounded-md border border-border text-text-secondary hover:bg-primary/5 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50"
                [attr.aria-label]="action.label"
                [attr.title]="action.title || action.label"
                [attr.data-action-id]="action.id"
                [disabled]="action.disabled || action.loading"
                (click)="actionClicked.emit(action.id)"
              >
                <app-icon
                  [name]="action.loading ? 'loader-2' : (action.icon ?? 'more-horizontal')"
                  [spin]="!!action.loading"
                  [size]="16"
                ></app-icon>
              </button>
            }
          }
        </div>
      </div>
    </header>
  `,
  styles: [
    `
      :host {
        display: block;
        flex-shrink: 0;
      }
      .crm-head {
        container-type: inline-size;
        /* The global sheet pads every <header>. */
        padding: 0;
      }
      .crm-head__bar {
        @apply flex flex-wrap items-center gap-x-3 gap-y-1 px-1 py-1;
      }
      /* On a phone the title is already in the bar of the panel. */
      .crm-head__title {
        @apply sr-only;
      }
      .crm-head__long {
        display: none;
      }
      .crm-head__actions {
        @apply ml-auto;
      }
      .crm-head__figures {
        @apply order-1 basis-full;
      }
      .crm-head__scroll {
        scrollbar-width: none;
      }
      .crm-head__scroll::-webkit-scrollbar {
        display: none;
      }
      /* «wrapFigures»: what does not fit goes to a second low line instead of
         sliding out of sight. The dot that starts a line falls out of the box. */
      .crm-head__scroll--wrap {
        @apply flex-wrap overflow-hidden whitespace-normal;
      }
      .crm-head__scroll--wrap > li {
        height: 1.25rem;
        margin-left: -0.75rem;
        margin-right: 0.75rem;
      }
      .crm-head__scroll--wrap .touch {
        height: 100%;
        min-height: 0;
      }
      .crm-head__dot {
        @apply inline-block w-3 shrink-0 text-center;
      }
      @container (min-width: 36rem) {
        .crm-head__title {
          @apply not-sr-only flex;
        }
        .crm-head__short {
          display: none;
        }
        .crm-head__long {
          display: inline;
        }
      }
      /* Everything fits in one row. */
      @container (min-width: 62rem) {
        .crm-head__bar {
          @apply flex-nowrap;
        }
        .crm-head__figures {
          @apply order-none flex-1 basis-0;
        }
      }
      /* Without tabs there is room for one row much earlier. */
      @container (min-width: 46rem) {
        .crm-head--tabless .crm-head__bar {
          @apply flex-nowrap;
        }
        .crm-head--tabless .crm-head__figures {
          @apply order-none flex-1 basis-0;
        }
      }
      /* Touch: rows stay low; the area around each control takes the touch too. */
      .touch {
        position: relative;
      }
      @media (pointer: coarse) {
        .crm-head__bar,
        .crm-head__actions {
          gap: 0.5rem;
        }
        .touch {
          min-width: 2.25rem;
          min-height: 2.25rem;
        }
        .touch::after {
          content: '';
          position: absolute;
          inset: -0.25rem;
        }
        /* The scrolling line would clip that area. */
        .crm-head__scroll {
          margin-block: -0.25rem;
          padding-block: 0.25rem;
        }
        .crm-head__scroll--wrap {
          margin-block: 0;
          padding-block: 0;
        }
        .crm-head__scroll--wrap > li {
          height: 1.5rem;
        }
      }
    `,
  ],
})
export class CrmCompactHeaderComponent {
  readonly title = input.required<string>();
  readonly icon = input.required<IconName>();
  /** Start of the `data-testid` of its parts. */
  readonly testPrefix = input('crm');
  readonly tabs = input<CrmHeaderTab[]>([]);
  readonly tabsLabel = input('');
  readonly figures = input<CrmHeaderFigure[]>([]);
  /** Long figures (money): they wrap on a narrow pane instead of scrolling. */
  readonly wrapFigures = input(false);
  readonly actions = input<CrmHeaderAction[]>([]);
  readonly connection = input<CrmHeaderConnection | null>(null);
  /** Hidden below `lg` (the screen shows something smaller there). */
  readonly hiddenBelowLg = input(false);

  readonly figureClicked = output<string>();
  readonly actionClicked = output<string>();
}
