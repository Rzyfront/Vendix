import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';

import { MenuCompactService } from '../../../core/services/menu-compact.service';
import { MenuFilterService } from '../../../core/services/menu-filter.service';
import { StartMenuService } from '../../../core/services/start-menu.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import {
  MenuScreen,
  START_MENU_MAX_FAVORITES,
  availableHome,
  favoriteScreens,
  menuScreens,
} from '../../../core/utils/start-menu.util';
import { ButtonComponent } from '../button/button.component';
import { DialogService } from '../dialog/dialog.service';
import { IconComponent } from '../icon/icon.component';
import { SelectorComponent, SelectorOption } from '../selector/selector.component';
import type { MenuItem } from '../sidebar/sidebar.component';

/** Valor del selector para «La de siempre»: `null` es su «sin elegir». */
const USUAL_HOME = '';

const toOption = ({ route, label, icon, group }: MenuScreen): SelectorOption => ({
  value: route,
  label,
  icon,
  description: group ?? undefined,
});

/**
 * «Inicio y menú» de «Mi perfil» (QUI-1395): pantalla de inicio, favoritos y
 * menú amplio o compacto. Cada elección se guarda sola, sin botón. Es un bloque
 * independiente: se puede montar en cualquier sección del perfil.
 *
 * Inicio y favoritos son del panel de tienda; en los demás solo va el menú.
 */
@Component({
  selector: 'app-my-profile-start-menu',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent, SelectorComponent],
  template: `
    <section
      class="space-y-6 rounded-2xl border border-border bg-surface p-4 shadow-sm md:p-6"
      aria-labelledby="start-menu-title"
    >
      <h2 id="start-menu-title" class="text-base font-semibold text-text-primary">Inicio y menú</h2>

      @if (isStore) {
        <div data-testid="start-menu-home">
          <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 class="text-sm font-semibold text-text-primary">Pantalla de inicio</h3>
            <span class="text-xs text-text-secondary">En todos tus equipos</span>
          </div>
          <app-selector
            ariaLabel="Pantalla de inicio"
            [searchable]="true"
            [options]="homeOptions()"
            [value]="home()"
            (valueChange)="chooseHome($event)"
          ></app-selector>
        </div>

        <div data-testid="start-menu-favorites">
          <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 class="text-sm font-semibold text-text-primary">Favoritos</h3>
            <span class="text-xs text-text-secondary">En todos tus equipos</span>
          </div>
          @if (favorites().length) {
            <ul class="m-0 mb-3 list-none divide-y divide-border rounded-xl border border-border p-0">
              @for (screen of favorites(); track screen.route) {
                <li class="flex min-h-11 items-center gap-3 pl-3">
                  <app-icon [name]="screen.icon" [size]="18" class="shrink-0 text-text-secondary"></app-icon>
                  <span class="min-w-0 flex-1 truncate text-sm text-text-primary">{{ screen.label }}</span>
                  @if (screen.group) {
                    <span class="hidden max-w-[40%] truncate text-xs text-text-secondary sm:block">{{
                      screen.group
                    }}</span>
                  }
                  <button
                    type="button"
                    class="flex h-11 w-11 shrink-0 items-center justify-center text-text-secondary hover:text-text-primary"
                    [attr.aria-label]="'Quitar ' + screen.label + ' de favoritos'"
                    (click)="removeFavorite(screen.route)"
                  >
                    <app-icon name="x" [size]="16"></app-icon>
                  </button>
                </li>
              }
            </ul>
          }
          @if (canAdd()) {
            <app-selector
              #picker
              ariaLabel="Agregar favorito"
              placeholder="Agregar favorito"
              [searchable]="true"
              [options]="favoriteOptions()"
              (valueChange)="addFavorite($event); picker.selectedValue.set(null)"
            ></app-selector>
          }
        </div>
      }

      <div role="group" aria-labelledby="menu-size-label" data-testid="start-menu-compact">
        <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 id="menu-size-label" class="text-sm font-semibold text-text-primary">Menú</h3>
          <span class="text-xs text-text-secondary">Solo en este equipo</span>
        </div>
        <div class="grid grid-cols-2 gap-2">
          @for (option of menuSizes; track option.label) {
            <button
              type="button"
              class="flex min-h-11 items-center justify-center gap-2 rounded-xl border-2 px-3 py-2 text-sm font-medium"
              [class.border-primary]="compact() === option.compact"
              [class.text-primary-on-tint]="compact() === option.compact"
              [class.border-border]="compact() !== option.compact"
              [class.text-text-secondary]="compact() !== option.compact"
              [attr.aria-pressed]="compact() === option.compact"
              (click)="chooseCompact(option.compact)"
            >
              <app-icon [name]="option.icon" [size]="18"></app-icon>
              {{ option.label }}
            </button>
          }
        </div>
        <p class="m-0 mt-2 text-xs text-text-secondary md:hidden">
          En el celular el menú siempre se ve amplio.
        </p>
      </div>

      <div class="flex justify-end">
        <app-button
          variant="outline"
          size="sm"
          data-testid="start-menu-reset"
          [disabled]="isFactory()"
          (clicked)="reset()"
        >
          Volver a los ajustes de fábrica
        </app-button>
      </div>
    </section>
  `,
})
export class MyProfileStartMenuComponent {
  private readonly startMenu = inject(StartMenuService);
  private readonly menuCompact = inject(MenuCompactService);
  private readonly menuFilter = inject(MenuFilterService);
  private readonly dialog = inject(DialogService);

  protected readonly isStore = inject(AuthFacade).userSettings()?.app_type === 'STORE_ADMIN';
  protected readonly menuSizes = [
    { label: 'Amplio', icon: 'panel-left-open', compact: false },
    { label: 'Compacto', icon: 'panel-left-close', compact: true },
  ] as const;

  /** El mismo menú que ve la persona: solo se ofrece lo que puede abrir. */
  private readonly menu = this.isStore
    ? toSignal(this.menuFilter.filteredTree$(this.menuFilter.currentMenuTree()), {
        initialValue: [] as MenuItem[],
      })
    : () => [] as MenuItem[];
  private readonly saved = this.startMenu.preference;

  protected readonly compact = this.menuCompact.compact;
  protected readonly home = computed(() => availableHome(this.menu(), this.saved().home) ?? USUAL_HOME);
  protected readonly homeOptions = computed<SelectorOption[]>(() => [
    { value: USUAL_HOME, label: 'La de siempre' },
    ...menuScreens(this.menu())
      .filter((screen) => screen.canBeHome)
      .map(toOption),
  ]);
  protected readonly favorites = computed(() => favoriteScreens(this.menu(), this.saved().favorites));
  protected readonly canAdd = computed(() => this.favorites().length < START_MENU_MAX_FAVORITES);
  protected readonly favoriteOptions = computed(() => {
    const chosen = new Set(this.saved().favorites);
    return menuScreens(this.menu())
      .filter((screen) => !chosen.has(screen.route))
      .map(toOption);
  });
  protected readonly isFactory = computed(
    () =>
      !this.compact() && (!this.isStore || (!this.saved().home && !this.saved().favorites.length)),
  );

  protected chooseHome(value: string | number | null): void {
    this.startMenu.save({ home: value ? String(value) : null });
  }

  protected addFavorite(value: string | number | null): void {
    if (!value) return;
    const all = this.saved().favorites;
    // Los que hoy no puede ver se conservan por si vuelven, mientras quepan.
    const kept =
      all.length < START_MENU_MAX_FAVORITES ? all : this.favorites().map((screen) => screen.route);
    this.startMenu.save({ favorites: [...kept, String(value)] });
  }

  protected removeFavorite(route: string): void {
    this.startMenu.save({ favorites: this.saved().favorites.filter((saved) => saved !== route) });
  }

  protected chooseCompact(compact: boolean): void {
    this.menuCompact.choose(compact);
  }

  protected async reset(): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Volver a los ajustes de fábrica',
      message: this.isStore
        ? 'Se quitan tu pantalla de inicio y tus favoritos, y el menú vuelve a ser amplio.'
        : 'El menú vuelve a ser amplio.',
      confirmText: 'Volver a fábrica',
      cancelText: 'Cancelar',
    });
    if (!confirmed) return;
    if (this.isStore) this.startMenu.save({ home: null, favorites: [] });
    this.menuCompact.choose(false);
  }
}
