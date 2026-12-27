import {
  AfterViewInit,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  input,
  output,
  signal,
  viewChild,
  inject,
  viewChildren,
} from '@angular/core';
import { prefersReducedMotion } from '../../utils/panel-reading.util';
import { IconComponent } from '../icon/icon.component';

export interface ScrollableTab {
  id: string;
  label: string;
  icon?: string;
  /** Draws a thin divider before this tab, to separate groups in one row. */
  dividerBefore?: boolean;
  /**
   * Caps a long label (e.g. a category name) with an ellipsis; the full label
   * goes to the tooltip (`title`).
   */
  truncate?: boolean;
}

export type ScrollableTabSize = 'xs' | 'sm' | 'md' | 'lg';

@Component({
  selector: 'app-scrollable-tabs',
  standalone: true,
  imports: [IconComponent],
  templateUrl: './scrollable-tabs.component.html',
  styleUrls: ['./scrollable-tabs.component.scss'],
})
export class ScrollableTabsComponent implements AfterViewInit {
  readonly tabs = input.required<ReadonlyArray<ScrollableTab>>();
  readonly activeTab = input.required<string>();
  readonly size = input<ScrollableTabSize>('md');
  readonly ariaLabel = input<string>('Tabs');
  /**
   * Id of the panel the tabs control. When set, the strip follows the WAI-ARIA
   * tabs pattern: `tablist` / `tab` roles, `aria-selected` / `aria-controls`,
   * only the active tab in the Tab order, and arrows (wrapping), Home and End
   * select and focus a tab. The panel takes `aria-labelledby` from
   * `tabElementId(activeTab)`. Without it the strip behaves as before.
   */
  readonly panelId = input<string | null>(null);
  /** `data-testid` of each tab: prefix + tab id (none when null). */
  readonly tabTestIdPrefix = input<string | null>(null);
  /**
   * Ids shown as active besides `activeTab`, for a row that combines two
   * filters (e.g. product nature + one category). Keyboard and ARIA tablist
   * logic keep following `activeTab`; without `panelId`, `aria-pressed`
   * announces every active tab.
   */
  readonly extraActiveTabs = input<ReadonlyArray<string>>([]);

  readonly tabChange = output<string>();

  readonly scroll_container =
    viewChild.required<ElementRef<HTMLElement>>('scroll_container');

  private readonly tab_buttons = viewChildren<ElementRef<HTMLButtonElement>>('tab_button');

  readonly show_left_arrow = signal(false);
  readonly show_right_arrow = signal(false);

  private resize_observer: ResizeObserver | null = null;
  private mutation_observer: MutationObserver | null = null;
  private destroyRef = inject(DestroyRef);

  readonly tab_icon_size = computed(() => {
    const map: Record<ScrollableTabSize, number> = {
      xs: 10,
      sm: 12,
      md: 12,
      lg: 14,
    };
    return map[this.size()];
  });

  readonly arrow_icon_size = computed(() => {
    const map: Record<ScrollableTabSize, number> = {
      xs: 12,
      sm: 14,
      md: 16,
      lg: 18,
    };
    return map[this.size()];
  });

  readonly wrapper_class = computed(() => `scrollable-tabs--${this.size()}`);

  private readonly active_ids = computed(
    () => new Set([this.activeTab(), ...this.extraActiveTabs()]),
  );

  isActive(tab_id: string): boolean {
    return this.active_ids().has(tab_id);
  }

  constructor() {
    effect(() => {
      const active_id = this.activeTab();
      // Wait for DOM update before scrolling active tab into view
      queueMicrotask(() => this.scrollActiveTabIntoView(active_id));
    });

    this.destroyRef.onDestroy(() => {
      this.resize_observer?.disconnect();
      this.resize_observer = null;
      this.mutation_observer?.disconnect();
      this.mutation_observer = null;
    });
  }

  ngAfterViewInit(): void {
    const el = this.scroll_container().nativeElement;

    this.resize_observer = new ResizeObserver(() => this.checkOverflow());
    this.resize_observer.observe(el);

    // The ResizeObserver only sees the box of the row, not its content: tabs
    // that arrive later (async data, counters, projected content) grow the
    // scroll width without resizing the row, and the arrows went stale.
    this.mutation_observer = new MutationObserver(() => this.checkOverflow());
    this.mutation_observer.observe(el, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    this.checkOverflow();
  }

  onScroll(): void {
    this.checkOverflow();
  }

  onTabClick(tab_id: string): void {
    this.tabChange.emit(tab_id);
  }

  /** Element id of a tab in tablist mode (`panelId` set). */
  tabElementId(tab_id: string): string {
    return `${this.panelId()}-tab-${tab_id}`;
  }

  /** Tablist mode only: arrows wrap around, Home / End jump to the ends. */
  onKeydown(event: KeyboardEvent): void {
    const tabs = this.tabs();
    if (!this.panelId() || !tabs.length) return;
    const current = Math.max(
      0,
      tabs.findIndex((tab) => tab.id === this.activeTab()),
    );
    let next: number;
    switch (event.key) {
      case 'ArrowRight':
        next = (current + 1) % tabs.length;
        break;
      case 'ArrowLeft':
        next = (current - 1 + tabs.length) % tabs.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = tabs.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    this.tabChange.emit(tabs[next].id);
    this.tab_buttons()[next]?.nativeElement.focus();
  }

  scrollLeft(): void {
    const el = this.scroll_container().nativeElement;
    const chunk = el.clientWidth * 0.75;
    el.scrollBy({ left: -chunk, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  }

  scrollRight(): void {
    const el = this.scroll_container().nativeElement;
    const chunk = el.clientWidth * 0.75;
    el.scrollBy({ left: chunk, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  }

  private checkOverflow(): void {
    const el = this.scroll_container()?.nativeElement;
    if (!el) return;

    const tolerance = 1;
    this.show_left_arrow.set(el.scrollLeft > tolerance);
    this.show_right_arrow.set(
      el.scrollLeft + el.clientWidth < el.scrollWidth - tolerance,
    );
  }

  private scrollActiveTabIntoView(tab_id: string): void {
    const container = this.scroll_container()?.nativeElement;
    if (!container) return;

    const tab_el = container.querySelector(
      `[data-tab-id="${tab_id}"]`,
    ) as HTMLElement;
    if (tab_el) {
      tab_el.scrollIntoView({
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        block: 'nearest',
        inline: 'nearest',
      });
    }
  }
}
