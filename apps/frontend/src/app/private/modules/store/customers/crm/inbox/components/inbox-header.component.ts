import { Component, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import { IconComponent } from '../../../../../../../shared/components';
import type { StickyHeaderActionButton } from '../../../../../../../shared/components';
import { INBOX_ROUTE, INBOX_TABS, SENT_EMAILS_ROUTE } from '../crm-inbox.utils';

/** One figure of the header line: «12 abiertas». */
export interface InboxFigure {
  id: string;
  value: number | string;
  label: string;
  /** It filters the list when pressed. */
  clickable?: boolean;
  /** Its filter is the one applied now. */
  active?: boolean;
  /** Tooltip, and what a screen reader says after the figure. */
  hint?: string;
}

export interface InboxConnection {
  label: string;
  live: boolean;
}

/**
 * QUI-1338 · Header of the Bandeja: title, views, figures in one line and
 * actions as icons, like «Mesas» in «Mi restaurante». One row on a wide pane,
 * two on a narrow one. With a chat open on a phone (`minimal`) only a thin
 * line with the unread count and the live connection stays.
 */
@Component({
  selector: 'app-crm-inbox-header',
  standalone: true,
  imports: [RouterLink, IconComponent],
  template: `
    @if (minimal()) {
      <div
        class="flex h-6 items-center gap-2 px-2 text-xs text-text-secondary lg:hidden"
        data-testid="inbox-header-minimal"
      >
        <p class="min-w-0 flex-1 truncate tabular-nums">
          <span class="font-semibold text-text-primary">Bandeja</span>
          @if (summary(); as text) {
            · {{ text }}
          }
        </p>
        @if (connection(); as state) {
          <span class="inline-flex shrink-0 items-center gap-1" role="status">
            <span
              class="h-1.5 w-1.5 rounded-full"
              [class]="state.live ? 'bg-success' : 'bg-warning'"
              aria-hidden="true"
            ></span>
            {{ state.label }}
          </span>
        }
      </div>
    }

    <!-- «data-ui-dense»: the phone rule that grows every button to 44 px would
         make the rows tall again; here only the touch area grows (styles). -->
    <header
      class="crm-inbox-head"
      [class.max-lg:hidden]="minimal()"
      data-ui-dense
      data-testid="inbox-header"
    >
      <div class="crm-inbox-head__bar">
        <h1
          class="crm-inbox-head__title shrink-0 items-center gap-1.5 text-sm font-bold text-text-primary"
        >
          <app-icon name="inbox" [size]="14" class="text-primary"></app-icon>
          Bandeja
        </h1>

        <nav class="flex shrink-0 p-0 items-center gap-1" aria-label="Vista de la Bandeja">
          @for (tab of tabs; track tab.id) {
            <a
              class="touch inline-flex h-8 items-center gap-1 whitespace-nowrap rounded-full border px-3 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              [class]="
                tab.id === view()
                  ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                  : 'border-transparent text-text-secondary hover:bg-primary/5'
              "
              [routerLink]="routes[tab.id]"
              [attr.aria-current]="tab.id === view() ? 'page' : null"
              [attr.data-testid]="'inbox-view-' + tab.id"
            >
              <span class="crm-inbox-head__short">{{ tab.shortLabel ?? tab.label }}</span>
              <span class="crm-inbox-head__long">{{ tab.label }}</span>
            </a>
          }
        </nav>

        <div class="crm-inbox-head__figures flex min-w-0 items-center gap-2">
          <ul
            class="crm-inbox-head__scroll flex min-w-0 flex-1 items-center overflow-x-auto whitespace-nowrap text-xs tabular-nums text-text-secondary"
            aria-label="Datos de la Bandeja"
            data-testid="inbox-figures"
          >
            @for (figure of figures(); track figure.id; let first = $first) {
              <li class="flex shrink-0 items-center" [attr.data-testid]="'figure-' + figure.id">
                @if (!first) {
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
              data-testid="inbox-connection"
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

        <div class="crm-inbox-head__actions flex shrink-0 items-center gap-1">
          @for (action of actions(); track action.id) {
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
      .crm-inbox-head {
        container-type: inline-size;
        /* The global sheet pads every <header>. */
        padding: 0;
      }
      .crm-inbox-head__bar {
        @apply flex flex-wrap items-center gap-x-3 gap-y-1 px-1 py-1;
      }
      /* On a phone the title is already in the bar of the panel. */
      .crm-inbox-head__title {
        @apply sr-only;
      }
      .crm-inbox-head__long {
        display: none;
      }
      .crm-inbox-head__actions {
        @apply ml-auto;
      }
      .crm-inbox-head__figures {
        @apply order-1 basis-full;
      }
      .crm-inbox-head__scroll {
        scrollbar-width: none;
      }
      .crm-inbox-head__scroll::-webkit-scrollbar {
        display: none;
      }
      @container (min-width: 36rem) {
        .crm-inbox-head__title {
          @apply not-sr-only flex;
        }
        .crm-inbox-head__short {
          display: none;
        }
        .crm-inbox-head__long {
          display: inline;
        }
      }
      /* Everything fits in one row. */
      @container (min-width: 62rem) {
        .crm-inbox-head__bar {
          @apply flex-nowrap;
        }
        .crm-inbox-head__figures {
          @apply order-none flex-1 basis-0;
        }
      }
      /* Touch: rows stay low; the area around each control takes the touch too. */
      .touch {
        position: relative;
      }
      @media (pointer: coarse) {
        .crm-inbox-head__bar,
        .crm-inbox-head__actions {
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
        .crm-inbox-head__scroll {
          margin-block: -0.25rem;
          padding-block: 0.25rem;
        }
      }
    `,
  ],
})
export class InboxHeaderComponent {
  readonly view = input.required<'conversations' | 'emails'>();
  readonly figures = input<InboxFigure[]>([]);
  readonly actions = input<StickyHeaderActionButton[]>([]);
  /** Live connection of the conversations; the emails have none. */
  readonly connection = input<InboxConnection | null>(null);
  /** A chat is open: below `lg` only the thin line stays. */
  readonly minimal = input(false);
  /** Text of the thin line, e.g. «5 sin leer». */
  readonly summary = input('');

  readonly figureClicked = output<string>();
  readonly actionClicked = output<string>();

  protected readonly tabs = INBOX_TABS;
  protected readonly routes: Record<string, string> = {
    conversations: INBOX_ROUTE,
    emails: SENT_EMAILS_ROUTE,
  };
}
