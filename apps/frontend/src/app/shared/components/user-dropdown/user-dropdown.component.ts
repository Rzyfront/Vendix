import {
  Component,
  computed,
  DestroyRef,
  HostListener,
  inject,
  OnInit,
  output,
  signal,
} from '@angular/core';
import { roleLabel } from '../../utils/role-label.util';
import { CommonModule } from '@angular/common';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { IconComponent } from '../icon/icon.component';
import {
  resolveAvatarSrc,
  UserAvatarComponent,
} from '../user-avatar/user-avatar.component';
import { UserUiService } from '../../services/user-ui.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { AuthService } from '../../../core/services/auth.service';
import { GlobalFacade } from '../../../core/store/global.facade';
import { EnvironmentSwitchService } from '../../../core/services/environment-switch.service';
import { EnvironmentContextService } from '../../../core/services/environment-context.service';
import { readStartMenu } from '../../../core/utils/start-menu.util';
import { FullscreenService } from '../../services/fullscreen.service';
import { ReadingPreferencesService } from '../../../core/services/reading-preferences.service';
import {
  normalizeUiScale,
  stepUiScale,
  uiScaleOption,
  UiScaleLevel,
  UiScaleService,
} from '../../../core/services/ui-scale.service';

/** Espera tras el último − / + antes de guardar: varios toques, un guardado. */
const UI_SCALE_SAVE_DELAY_MS = 400;

export interface UserMenuOption {
  label: string;
  icon: string;
  action: () => void;
  type?: 'default' | 'danger';
  condition?: () => boolean;
  /** Shows the "new modules" counter (they are activated in «Mi perfil»). */
  showsNewModulesBadge?: boolean;
}

@Component({
  selector: 'app-user-dropdown',
  standalone: true,
  imports: [CommonModule, IconComponent, UserAvatarComponent],
  template: `
    <div class="user-dropdown-container" [class.open]="isOpen()">
      <!-- Desktop: Full trigger with user info -->
      <button
        class="user-trigger user-trigger-full hidden md:flex"
        (click)="toggleDropdown()"
        [attr.aria-expanded]="isOpen()"
        aria-label="Menú de usuario"
      >
        <div class="user-avatar" style="position: relative;">
          <app-user-avatar
            class="user-initials"
            [src]="user.avatarUrl"
            [initials]="user.initials"
            fallback="US"
            [alt]="user.name"
            (loadError)="onAvatarError()"
          ></app-user-avatar>
          @if (hasNewModules()) {
            <span class="settings-badge"></span>
          }
        </div>
        <div class="user-info">
          <span class="user-name">{{ user.name || 'Usuario' }}</span>
          <span class="user-role">{{ user.role || 'Administrador' }}</span>
        </div>
        <app-icon
          name="chevron"
          [size]="14"
          class="chevron-icon"
          [class.rotate]="isOpen()"
        >
        </app-icon>
      </button>

      <!-- Mobile: Minimal trigger -->
      <button
        class="user-trigger user-trigger-minimal flex md:hidden"
        (click)="toggleDropdown()"
        [attr.aria-expanded]="isOpen()"
        aria-label="Menú de usuario"
      >
        <div class="user-avatar-minimal" style="position: relative;">
          <app-user-avatar
            class="user-initials"
            [src]="user.avatarUrl"
            [initials]="user.initials"
            fallback="US"
            [alt]="user.name"
            (loadError)="onAvatarError()"
          ></app-user-avatar>
          @if (hasNewModules()) {
            <span class="settings-badge"></span>
          }
        </div>
      </button>

      <div class="dropdown-menu" [class.show]="isOpen()">
        <div class="dropdown-header">
          <div class="header-avatar">
            <app-user-avatar
              [src]="user.avatarUrl"
              [initials]="user.initials"
              fallback="US"
              [alt]="user.name"
              (loadError)="onAvatarError()"
            ></app-user-avatar>
          </div>
          <div class="header-info">
            <p class="header-name">{{ user.name || 'Usuario' }}</p>
            <p class="header-email">{{ user.email || 'user@example.com' }}</p>
          </div>
        </div>

        <div class="dropdown-divider"></div>

        <!-- New Modules Info Banner -->
        @if (newModuleCount(); as count) {
          <div class="new-modules-banner">
            <app-icon name="info" [size]="16" class="banner-icon"></app-icon>
            <span class="banner-text">
              Tienes <strong>{{ count }}</strong>
              {{
                count === 1
                  ? 'módulo nuevo disponible'
                  : 'módulos nuevos disponibles'
              }}. Actívalos en <strong>Mi perfil</strong>, pestaña
              <strong>Preferencias</strong>.
            </span>
          </div>
        }

        <!-- QUI-1229: tamaño de la interfaz, rápido (se guarda en la cuenta) -->
        <div
          class="ui-scale-row"
          role="group"
          aria-labelledby="user-dropdown-ui-scale-label"
          data-testid="user-dropdown-ui-scale"
        >
          <app-icon name="type" [size]="18" class="item-icon"></app-icon>
          <span id="user-dropdown-ui-scale-label" class="item-label">Tamaño</span>
          <div class="ui-scale-stepper">
            <button
              #decreaseUiScale
              type="button"
              class="ui-scale-step"
              data-testid="ui-scale-decrease"
              aria-label="Reducir el tamaño de la interfaz"
              [disabled]="!canDecreaseUiScale()"
              (click)="changeUiScale(-1, increaseUiScale, $event)"
            >
              <app-icon name="minus" [size]="16"></app-icon>
            </button>
            <span
              class="ui-scale-value"
              data-testid="ui-scale-value"
              aria-live="polite"
              >{{ uiScaleLabel() }}</span
            >
            <button
              #increaseUiScale
              type="button"
              class="ui-scale-step"
              data-testid="ui-scale-increase"
              aria-label="Aumentar el tamaño de la interfaz"
              [disabled]="!canIncreaseUiScale()"
              (click)="changeUiScale(1, decreaseUiScale, $event)"
            >
              <app-icon name="plus" [size]="16"></app-icon>
            </button>
          </div>
        </div>

        <div class="dropdown-divider"></div>

        <div class="dropdown-content">
          @for (option of visibleMenuOptions; track option) {
            <button
              class="dropdown-item"
              [class.danger]="option.type === 'danger'"
              (click)="handleOptionClick(option)"
            >
              <app-icon
                [name]="option.icon"
                [size]="18"
                class="item-icon"
              ></app-icon>
              <span class="item-label">{{ option.label }}</span>
              @if (option.showsNewModulesBadge && newModuleCount(); as count) {
                <span class="settings-sync-badge">{{ count }}</span>
              }
            </button>
          }
        </div>
      </div>
    </div>
  `,
  styleUrls: ['./user-dropdown.component.scss'],
})
export class UserDropdownComponent implements OnInit {
  readonly closeDropdown = output<void>();

  readonly isOpen = signal(false);
  readonly isFullscreen = signal(false);
  private authFacade = inject(AuthFacade);
  private authService = inject(AuthService);
  private globalFacade = inject(GlobalFacade);
  private environmentSwitchService = inject(EnvironmentSwitchService);
  private environmentContextService = inject(EnvironmentContextService);
  private destroyRef = inject(DestroyRef);

  private fullscreenService = inject(FullscreenService);
  private userUiService = inject(UserUiService);
  private uiScaleService = inject(UiScaleService);
  private readingPreferences = inject(ReadingPreferencesService);

  /** Nivel visible (el guardado o el que está por guardarse). */
  private readonly uiScale = this.uiScaleService.level;
  readonly uiScaleLabel = computed(() => uiScaleOption(this.uiScale()).label);
  readonly canDecreaseUiScale = computed(
    () => stepUiScale(this.uiScale(), -1) !== null,
  );
  readonly canIncreaseUiScale = computed(
    () => stepUiScale(this.uiScale(), 1) !== null,
  );
  private uiScaleSaveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Último nivel enviado a la cuenta (puede seguir en vuelo). */
  private lastSentUiScale: UiScaleLevel | null = null;

  // Signal-based properties from facades
  readonly hasNewModules = this.authFacade.hasNewModules;
  readonly newModuleCount = this.authFacade.newModuleCount;

  constructor() {
    // Un cambio aún sin enviar no se pierde si el menú desaparece.
    this.destroyRef.onDestroy(() => this.flushUiScaleSave());
  }

  ngOnInit() {
    this.fullscreenService.isFullscreen
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((isFullscreen) => {
        this.isFullscreen.set(isFullscreen);
        this.updateFullscreenOption();
      });

    // Refresh default_panel_ui from API to detect new modules accurately
    // This ensures badges work even if localStorage has stale defaults
    const syncReading = this.readingPreferences.beginSync();
    this.authService
      .getSettings()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          const settings = response.data || response;
          if (settings.default_panel_ui) {
            this.authFacade.setDefaultPanelUi(settings.default_panel_ui);
          }
          // QUI-1395: inicio, favoritos y lectura elegidos en otro equipo.
          if (settings.config) {
            this.authFacade.startMenuSynced(readStartMenu(settings.config));
            syncReading(settings.config.reading);
          }
        },
      });
  }
  get user() {
    const context = this.globalFacade.getUserContext();
    if (!context?.user) {
      return {
        name: 'Usuario',
        email: 'user@example.com',
        role: 'Administrador',
        initials: 'US',
        avatarUrl: null as string | null,
      };
    }

    const { user } = context;
    // Build full name from first_name and last_name
    const firstName = user.first_name || '';
    const lastName = user.last_name || '';
    const fullName = [firstName, lastName].filter(Boolean).join(' ');
    const name = fullName || user.name || 'Usuario';
    const email = user.email || 'user@example.com';
    const initials = this.generateInitials(name !== 'Usuario' ? name : email);

    return {
      name,
      email,
      role: this.getRoleDisplay(context),
      initials,
      avatarUrl: resolveAvatarSrc(user.avatar_url),
    };
  }

  private avatarRefreshRequested = false;

  /**
   * The session keeps the signed avatar URL across reloads; once it expires
   * the image fails and the initials show. Ask /auth/me once for a fresh
   * signed URL so the photo comes back without logging in again.
   */
  onAvatarError(): void {
    if (this.avatarRefreshRequested) return;
    this.avatarRefreshRequested = true;
    this.authFacade.refreshUser();
  }

  menuOptions: UserMenuOption[] = [
    // «Mi perfil» is the only user-settings entry: profile, notifications and
    // preferences are tabs inside it (see my-profile-sections.ts). New user
    // settings become a section there, never a new option here. (The
    // «Tamaño» − / + row above is a shortcut to an existing preference,
    // requested for QUI-1229.)
    {
      label: 'Mi perfil',
      icon: 'user',
      action: () => this.goToProfile(),
      showsNewModulesBadge: true,
    },
    {
      label: 'Pantalla completa',
      icon: 'fullscreen-enter',
      action: () => this.toggleFullscreen(),
      condition: () =>
        this.fullscreenService.isFullscreenSupported() && !this.isFullscreen(),
    },
    {
      label: 'Salir de pantalla completa',
      icon: 'fullscreen-exit',
      action: () => this.exitFullscreen(),
      condition: () => this.isFullscreen(),
    },
    {
      label: 'Administrar organización',
      icon: 'building',
      action: () => this.switchToOrganization(),
      condition: () => this.canSwitchToOrganization(),
    },
    {
      label: 'Ir a tienda',
      icon: 'store',
      action: () => this.switchToStore(),
      condition: () => this.canSwitchToStore(),
    },
    {
      label: 'Cerrar sesión',
      icon: 'logout',
      action: () => this.logout(),
      type: 'danger',
    },
  ];

  get visibleMenuOptions(): UserMenuOption[] {
    return this.menuOptions.filter(
      (option) => !option.condition || option.condition(),
    );
  }

  @HostListener('document:click', ['$event'])
  onClickOutside(event: MouseEvent) {
    const target = event.target as HTMLElement;
    if (!this.elementContains(target)) {
      this.isOpen.set(false);
      // TODO: The 'emit' function requires a mandatory void argument
      this.closeDropdown.emit();
    }
  }

  @HostListener('keydown.escape')
  onEscape() {
    this.isOpen.set(false);
    // TODO: The 'emit' function requires a mandatory void argument
    this.closeDropdown.emit();
  }

  toggleDropdown() {
    this.isOpen.update((v) => !v);
    if (this.isOpen()) {
      // TODO: The 'emit' function requires a mandatory void argument
      this.closeDropdown.emit();
    }
  }

  private elementContains(target: HTMLElement): boolean {
    const element = document.querySelector('.user-dropdown-container');
    return element?.contains(target) || false;
  }

  /**
   * − / +: cambia el tamaño al instante (vista previa) y lo guarda en la
   * cuenta del usuario. El effect de auth lo fija al confirmarse y lo revierte
   * si el guardado falla. El menú sigue abierto para seguir ajustando.
   */
  changeUiScale(
    direction: -1 | 1,
    opposite?: HTMLElement,
    event?: MouseEvent,
  ): void {
    const next = stepUiScale(this.uiScale(), direction);
    if (!next) return;
    // Se mantiene en pantalla hasta que la cuenta lo confirme, aunque antes
    // llegue la respuesta de un guardado anterior.
    this.uiScaleService.setPending(next);
    // En el límite el botón pulsado se deshabilita: el foco del teclado pasa
    // al otro en vez de perderse. Un clic de ratón o toque (detail > 0) no
    // mueve el foco.
    const fromKeyboard = !event || event.detail === 0;
    if (fromKeyboard && !stepUiScale(next, direction)) opposite?.focus();
    if (this.uiScaleSaveTimer) clearTimeout(this.uiScaleSaveTimer);
    this.uiScaleSaveTimer = setTimeout(
      () => this.flushUiScaleSave(),
      UI_SCALE_SAVE_DELAY_MS,
    );
  }

  private flushUiScaleSave(): void {
    if (!this.uiScaleSaveTimer) return;
    clearTimeout(this.uiScaleSaveTimer);
    this.uiScaleSaveTimer = null;
    const level = this.uiScale();
    // `PUT /auth/settings` reemplaza `config`: se guarda sobre el vigente.
    const current = this.authFacade.userSettings?.();
    const config = current?.config ?? {};
    const preferences = config.preferences ?? {};
    const stored = normalizeUiScale(preferences.ui_scale);
    // Volvió al guardado y no hay otro nivel enviado por confirmar: nada que
    // enviar. Si lo hay, se envía igual para que el último toque gane.
    if (level === stored && (this.lastSentUiScale ?? stored) === stored) {
      this.uiScaleService.setSaved(level);
      return;
    }
    this.lastSentUiScale = level;
    this.authFacade.updateUserSettings(
      { config: { ...config, preferences: { ...preferences, ui_scale: level } } },
      { silent: true },
    );
  }

  handleOptionClick(option: UserMenuOption) {
    option.action();
    this.isOpen.set(false);
    // TODO: The 'emit' function requires a mandatory void argument
    this.closeDropdown.emit();
  }

  private goToProfile() {
    this.userUiService.openProfile();
    this.isOpen.set(false);
    // TODO: The 'emit' function requires a mandatory void argument
    this.closeDropdown.emit();
  }

  private logout() {
    this.authFacade.logout();
    this.isOpen.set(false);
    // TODO: The 'emit' function requires a mandatory void argument
    this.closeDropdown.emit();
  }

  private generateInitials(name: string): string {
    return name
      .split(' ')
      .filter((word) => word.length > 0)
      .map((word) => word[0].toUpperCase())
      .slice(0, 2)
      .join('');
  }

  private getRoleDisplay(context: any): string {
    if (!context?.user) return 'Administrador';

    const { user, organization, store } = context;

    // Lógica para mostrar el rol más relevante
    if (user.roles?.includes('super_admin')) return 'Super Administrador';
    if (user.roles?.includes('admin')) return 'Administrador';
    if (user.roles?.includes('owner')) {
      if (organization && store) return `Dueño de ${store.name}`;
      if (organization) return `Dueño de ${organization.name}`;
      return 'Dueño';
    }
    if (user.roles?.includes('manager')) {
      if (store) return `Gerente de ${store.name}`;
      return 'Gerente';
    }

    return roleLabel(user.roles?.[0]) || 'Usuario';
  }

  private canSwitchToOrganization(): boolean {
    const canSwitch = this.environmentContextService.canSwitchToOrganization();
    return canSwitch;
  }

  private async switchToOrganization(): Promise<void> {
    try {
      const success =
        await this.environmentSwitchService.performEnvironmentSwitch(
          'ORG_ADMIN',
        );

      if (!success) {
        // El fallo se maneja en el servicio con la redirección
      }
    } catch (error) {
      // Error al cambiar de entorno
    }
  }

  private async switchToStore(): Promise<void> {
    try {
      const user = this.globalFacade.getUserContext()?.user;
      const availableStores = user?.stores || [];

      if (availableStores.length === 0) {
        return;
      }

      const firstStore = availableStores[0];
      const success =
        await this.environmentSwitchService.performEnvironmentSwitch(
          'STORE_ADMIN',
          firstStore.slug,
        );

      if (!success) {
        // El fallo se maneja en el servicio con la redirección
      }
    } catch (error) {
      // Error al cambiar de entorno
    }
  }

  private canSwitchToStore(): boolean {
    const canSwitch = this.environmentContextService.canSwitchToStore();
    return canSwitch;
  }

  private async toggleFullscreen(): Promise<void> {
    try {
      await this.fullscreenService.toggleFullscreen();
    } catch (error) {
      // Error al entrar en pantalla completa
    }
  }

  private async exitFullscreen(): Promise<void> {
    try {
      await this.fullscreenService.exitFullscreen();
    } catch (error) {
      // Error al salir de pantalla completa
    }
  }

  private updateFullscreenOption(): void {
    // Las opciones se actualizan automáticamente mediante las condiciones.
  }
}
