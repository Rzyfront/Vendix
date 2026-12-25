import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  type WritableSignal,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, NavigationStart, Router, RouterLink, RouterOutlet } from '@angular/router';

import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { InputsearchComponent } from '../../../../../../shared/components/inputsearch/inputsearch.component';
import { warnOnUnload } from '../../templates/shared/unsaved-changes.guard';
import { SETTINGS_CENTER_ROUTE } from '../settings-center.constant';
import { SettingsCenterService } from '../settings-center.service';
import { SettingsDraftService } from '../settings-draft.service';
import { SettingsSaveBarComponent } from './settings-save-bar.component';
import { SettingsSearchResultsComponent } from './settings-search-results.component';
import { PanelHistoryService } from '../../../../../../shared/services/panel-history.service';

const pathOf = (url: string): string => url.split(/[?#]/)[0];

/**
 * QUI-1228 · Template of every Configuración screen: fixed header with the
 * quick jump between sections and the search, the content at one width, and
 * the save bar.
 */
@Component({
  selector: 'app-settings-center-shell',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    RouterLink,
    RouterOutlet,
    IconComponent,
    InputsearchComponent,
    SettingsSaveBarComponent,
    SettingsSearchResultsComponent,
  ],
  host: {
    class: 'block',
    '(document:click)': 'onDocumentClick($event)',
    '(keydown.escape)': 'closePanels()',
  },
  template: `
    @if (section(); as current) {
      <header class="sticky top-0 z-30 -mx-1 border-b border-border bg-surface px-3 py-2 md:-mx-4 md:px-4" #header>
        <div class="mx-auto flex w-full max-w-5xl items-center gap-2">
          <button
            type="button"
            class="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-text-secondary hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary md:hidden"
            (click)="panelHistory.back(root)"
            aria-label="Atrás"
          >
            <app-icon name="arrow-left" [size]="20" />
          </button>
          <div class="relative min-w-0 flex-1 md:flex-none" (focusout)="onFocusOut($event, menuOpen)">
            <h1>
              <button
                #trigger
                type="button"
                class="inline-flex h-10 max-w-full items-center gap-2 rounded-xl border border-border bg-surface px-3 text-sm font-bold text-text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:h-11"
                aria-controls="settings-sections-menu"
                [attr.aria-expanded]="menuOpen()"
                (click)="toggleMenu()"
              >
                <app-icon [name]="current.icon" [size]="16" class="shrink-0" />
                <span class="truncate">{{ current.label }}</span>
                <app-icon name="chevron-down" [size]="16" class="shrink-0" />
              </button>
            </h1>
            @if (menuOpen()) {
              <nav
                id="settings-sections-menu"
                class="absolute left-0 top-full z-10 mt-2 max-h-[75dvh] w-72 max-w-full overflow-y-auto rounded-2xl border border-border bg-surface p-2 shadow-md md:max-w-none"
                aria-label="Ir a otra sección"
              >
                @for (option of center.sections(); track option.id) {
                  <a
                    class="flex min-h-10 items-center rounded-xl px-3 text-sm transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    [class]="
                      option.id === current.id
                        ? 'bg-primary/10 font-semibold text-primary-on-tint'
                        : 'text-text-primary'
                    "
                    [routerLink]="[root, option.id]"
                    [attr.aria-current]="option.id === current.id ? 'page' : null"
                    (click)="closePanels()"
                    >{{ option.label }}</a
                  >
                }
              </nav>
            }
          </div>
          <div
            class="relative hidden flex-1 md:block"
            (focusin)="searchOpen.set(true)"
            (focusout)="onFocusOut($event, searchOpen)"
          >
            <app-inputsearch
              placeholder="Buscar un ajuste"
              ariaLabel="Buscar un ajuste"
              [debounceTime]="0"
              (searchChange)="onSearch($event)"
              (enter)="results()?.openFirst()"
            />
            @if (searchOpen() && query().trim()) {
              <div
                class="absolute left-0 right-0 top-full z-10 mt-2 max-h-[75dvh] overflow-y-auto rounded-2xl border border-border bg-surface p-2 shadow-md"
              >
                <app-settings-search-results [query]="query()" (opened)="closePanels()" />
              </div>
            }
          </div>
        </div>
      </header>
    }
    <div class="mx-auto w-full max-w-5xl px-1 py-4 md:px-0">
      <router-outlet />
      <app-settings-save-bar />
    </div>
  `,
})
export class SettingsCenterShellComponent {
  protected readonly panelHistory = inject(PanelHistoryService);
  protected readonly center = inject(SettingsCenterService);
  protected readonly root = SETTINGS_CENTER_ROUTE;
  private readonly router = inject(Router);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly header = viewChild<ElementRef<HTMLElement>>('header');
  private readonly trigger = viewChild<ElementRef<HTMLElement>>('trigger');

  private readonly path = signal(pathOf(this.router.url));
  protected readonly section = computed(() => {
    const id = this.path().slice(SETTINGS_CENTER_ROUTE.length + 1).split('/')[0];
    return this.center.sections().find((section) => section.id === id) ?? null;
  });

  protected readonly menuOpen = signal(false);
  protected readonly searchOpen = signal(false);
  protected readonly query = signal('');
  protected readonly results = viewChild(SettingsSearchResultsComponent);

  /** Where the list of sections was, so «Atrás» returns to the same point. */
  private homeScroll = 0;

  constructor() {
    warnOnUnload(inject(SettingsDraftService).dirty);
    this.router.events.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (event instanceof NavigationStart && this.path() === SETTINGS_CENTER_ROUTE) {
        this.homeScroll = this.scroller()?.scrollTop ?? 0;
      }
      if (event instanceof NavigationEnd) this.onNavigated(pathOf(event.urlAfterRedirects));
    });
  }

  protected toggleMenu(): void {
    this.searchOpen.set(false);
    this.menuOpen.update((open) => !open);
  }

  protected onSearch(query: string): void {
    this.menuOpen.set(false);
    this.searchOpen.set(true);
    this.query.set(query);
  }

  protected closePanels(): void {
    // Focus would be lost with the option that had it.
    if (this.menuOpen()) this.trigger()?.nativeElement.focus();
    this.menuOpen.set(false);
    this.searchOpen.set(false);
  }

  /** Tab out of a panel closes it. Without a next element, the click decides. */
  protected onFocusOut(event: FocusEvent, panel: WritableSignal<boolean>): void {
    const next = event.relatedTarget as Node | null;
    if (next && !(event.currentTarget as HTMLElement).contains(next)) panel.set(false);
  }

  protected onDocumentClick(event: MouseEvent): void {
    if (this.header()?.nativeElement.contains(event.target as Node)) return;
    this.menuOpen.set(false);
    this.searchOpen.set(false);
  }

  private onNavigated(path: string): void {
    if (path === this.path()) return;
    this.path.set(path);
    // Also when the browser's own «Atrás» changes the page.
    this.menuOpen.set(false);
    this.searchOpen.set(false);
    const top = path === SETTINGS_CENTER_ROUTE ? this.homeScroll : 0;
    // After the new page is painted; a row asked by link scrolls itself later.
    requestAnimationFrame(() => {
      if (path === SETTINGS_CENTER_ROUTE || !this.router.url.includes('?')) this.scroller()?.scrollTo({ top });
    });
  }

  /** The admin layout scrolls inside its `<main>`, not in the window. */
  private scroller(): HTMLElement | null {
    return this.host.nativeElement.closest('main');
  }
}
