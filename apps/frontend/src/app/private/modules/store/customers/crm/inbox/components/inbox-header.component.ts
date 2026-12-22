import { Component, computed, input, output } from '@angular/core';
import type { StickyHeaderActionButton } from '../../../../../../../shared/components';
import {
  CrmCompactHeaderComponent,
  CrmHeaderConnection,
  CrmHeaderFigure,
  CrmHeaderTab,
} from '../../shared/crm-compact-header.component';
import { INBOX_ROUTE, INBOX_TABS, SENT_EMAILS_ROUTE } from '../crm-inbox.utils';

export type InboxFigure = CrmHeaderFigure;
export type InboxConnection = CrmHeaderConnection;

/**
 * QUI-1338 · Header of the Bandeja: the compact header of the CRM with its two
 * views. With a chat open on a phone (`minimal`) only a thin line with the
 * unread count and the live connection stays.
 */
@Component({
  selector: 'app-crm-inbox-header',
  standalone: true,
  imports: [CrmCompactHeaderComponent],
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

    <app-crm-compact-header
      title="Bandeja"
      icon="inbox"
      testPrefix="inbox"
      tabsLabel="Vista de la Bandeja"
      [tabs]="tabs()"
      [figures]="figures()"
      [actions]="actions()"
      [connection]="connection()"
      [hiddenBelowLg]="minimal()"
      (figureClicked)="figureClicked.emit($event)"
      (actionClicked)="actionClicked.emit($event)"
    ></app-crm-compact-header>
  `,
  styles: [
    `
      :host {
        display: block;
        flex-shrink: 0;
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

  protected readonly tabs = computed<CrmHeaderTab[]>(() =>
    INBOX_TABS.map((tab) => ({
      id: tab.id,
      label: tab.label,
      shortLabel: tab.shortLabel,
      route: tab.id === 'emails' ? SENT_EMAILS_ROUTE : INBOX_ROUTE,
      active: tab.id === this.view(),
    })),
  );
}
