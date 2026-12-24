import { ChangeDetectionStrategy, Component, computed, input, output, viewChild } from '@angular/core';

import { FormsModule } from '@angular/forms';

import type { IconName } from '../icon/icons.registry';
import { InputsearchComponent } from '../inputsearch/inputsearch.component';
import { OptionsDropdownComponent } from '../options-dropdown/options-dropdown.component';
import type {
  DropdownAction,
  FilterConfig,
  FilterValues,
} from '../options-dropdown/options-dropdown.interfaces';

/**
 * Where the bar sticks on mobile, below whatever is already sticky above it:
 * - `stats`: standard list page with sticky stats (99px).
 * - `header`: under an `app-sticky-header` without tabs (52px).
 * - `tabs`: under an `app-sticky-header` with tabs, without sticky stats.
 * - `header-tabs`: under an `app-sticky-header` with tabs and sticky stats.
 * - `top`: nothing sticky above.
 * - `none`: the bar does not stick.
 */
export type ListSearchBarOffset =
  | 'stats'
  | 'header'
  | 'tabs'
  | 'header-tabs'
  | 'top'
  | 'none';

/** Literal classes so Tailwind keeps them in the build. */
const OFFSET_CLASSES: Record<ListSearchBarOffset, string> = {
  stats: 'sticky z-10 bg-background -mt-[5px] top-[99px]',
  header: 'sticky z-10 bg-background -mt-[5px] top-[52px]',
  tabs: 'sticky z-10 bg-background top-header-tabs',
  'header-tabs': 'sticky z-10 bg-background -mt-[5px] top-header-tabs-search',
  top: 'sticky z-10 bg-background top-0',
  none: '',
};

/**
 * Model search bar of the admin lists: one row with the search box taking all
 * the free width and the options, filters and page buttons on its right.
 * Sticky on mobile with a soft shadow on its controls; plain row from `md` up.
 *
 * Content slots: default (between the box and the options), `[barStart]`
 * (left of the box), `[barEnd]` (after the options) and `[barBelow]` (own
 * line under the row). See README.md.
 */
@Component({
  selector: 'app-list-search-bar',
  standalone: true,
  imports: [FormsModule, InputsearchComponent, OptionsDropdownComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  // The host itself is the sticky element: a sticky child of an inline host
  // would have no room to stick.
  host: {
    role: 'search',
    '[attr.aria-label]': 'listName() || null',
    '[class]': 'containerClasses()',
  },
  template: `
      <div class="flex flex-col gap-2 md:flex-row md:items-center md:gap-4">
        @if (title()) {
          <h2
            class="text-[13px] font-bold text-gray-600 tracking-wide md:shrink-0 md:text-lg md:font-semibold md:text-text-primary"
          >
            {{ title() }}
          </h2>
        }

        <!-- One row; it only wraps when the page adds fields that do not fit. -->
        <div class="flex w-full min-w-0 flex-wrap items-center gap-2 md:flex-1">
          <ng-content select="[barStart]"></ng-content>

          <app-inputsearch
            class="min-w-28 flex-1 basis-28 shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:shadow-none rounded-[10px]"
            size="sm"
            [placeholder]="searchPlaceholder()"
            [ariaLabel]="searchAriaLabel()"
            [debounceTime]="debounceTime()"
            [ngModel]="searchValue()"
            (ngModelChange)="termChange.emit($event)"
            (searchChange)="searchChange.emit($event)"
            (clear)="searchClear.emit()"
          ></app-inputsearch>

          <ng-content></ng-content>

          @if (showOptions()) {
            <app-options-dropdown
              class="shrink-0 shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:shadow-none rounded-[10px]"
              [triggerLabel]="triggerLabel()"
              [triggerIcon]="triggerIcon()"
              [filters]="filters()"
              [filterValues]="filterValues()"
              [actions]="actions()"
              [singleActionAsMenu]="singleActionAsMenu()"
              [adaptive]="true"
              [isLoading]="isLoading()"
              (filterChange)="filterChange.emit($event)"
              (clearAllFilters)="clearAllFilters.emit()"
              (actionClick)="actionClick.emit($event)"
            ></app-options-dropdown>
          }

          <ng-content select="[barEnd]"></ng-content>
        </div>
      </div>

      <ng-content select="[barBelow]"></ng-content>
  `,
})
export class ListSearchBarComponent {
  /**
   * Name of the list ("Recetas"). Not shown: it tells screen readers which
   * list the box searches, since the module already shows its name on top.
   */
  readonly label = input('');
  /**
   * Visible title, only where it helps: pages with several lists or sections
   * inside a detail. A module with a single list uses `label` instead.
   */
  readonly title = input('');
  readonly placeholder = input('Buscar...');
  /** Accessible name of the box; by default, the list name plus the placeholder. */
  readonly searchLabel = input('');
  /**
   * Size of the list and its plural name in lower case ("recetas"). Together
   * they turn the placeholder into «Buscar en 12 recetas…»; use them when the
   * page shows the amount nowhere else.
   */
  readonly total = input<number | null | undefined>(null);
  readonly itemsName = input('');
  readonly debounceTime = input(300);
  /** Current term of the page, so a restored search shows in the box. */
  readonly searchValue = input('');
  readonly offset = input<ListSearchBarOffset>('stats');
  /**
   * `true` (default) keeps the desktop row styles (padding + bottom border,
   * for use inside a card). `false` for a bar that only renders on mobile.
   */
  readonly desktopRow = input(true);

  readonly filters = input<FilterConfig[]>([]);
  readonly filterValues = input<FilterValues>({});
  readonly actions = input<DropdownAction[]>([]);
  readonly singleActionAsMenu = input(false);
  readonly isLoading = input(false);
  readonly triggerLabel = input('Opciones');
  readonly triggerIcon = input<IconName>('plus');
  /** Hides the options dropdown when the list has no filters nor actions. */
  readonly showOptions = input(true);

  /** Term after the debounce. */
  readonly searchChange = output<string>();
  /** Term on every keystroke, without debounce. */
  readonly termChange = output<string>();
  /** The person emptied the box with its button (emitted without debounce). */
  readonly searchClear = output<void>();
  readonly filterChange = output<FilterValues>();
  readonly clearAllFilters = output<void>();
  readonly actionClick = output<string>();

  private readonly searchInput = viewChild(InputsearchComponent);

  /**
   * Empties the search box from the page (e.g. the «Limpiar filtros» of an
   * empty state): the box is owned here, so clearing the page's term alone
   * would leave the old text on screen. Emits `searchChange('')` as typing would.
   */
  clearSearch(): void {
    this.searchInput()?.setValue('');
  }

  /** Shows a term that changed outside the box (e.g. the URL), even while focused. */
  setSearch(term: string): void {
    const box = this.searchInput();
    if (box && box.value() !== term) box.setValue(term);
  }

  protected readonly listName = computed(() => this.label() || this.title());

  protected readonly searchPlaceholder = computed(() => {
    const total = this.total() ?? 0;
    const items = this.itemsName();
    return items && total > 1
      ? `Buscar en ${total.toLocaleString('es-CO')} ${items}…`
      : this.placeholder();
  });

  protected readonly searchAriaLabel = computed(
    () =>
      this.searchLabel() ||
      (this.listName() ? `${this.listName()}: ${this.placeholder()}` : ''),
  );

  protected readonly containerClasses = computed(() =>
    [
      'block px-2 py-1.5',
      OFFSET_CLASSES[this.offset()],
      this.desktopRow()
        ? 'md:mt-0 md:static md:bg-transparent md:px-6 md:py-4 md:border-b md:border-border'
        : '',
    ].join(' '),
  );
}
