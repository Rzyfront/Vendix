import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NgTemplateOutlet } from '@angular/common';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { map } from 'rxjs';

import { MyAttendanceComponent } from '../../../private/modules/store/attendance/components/my-attendance.component';
import { MyNotificationsComponent } from '../../../private/modules/store/my-notifications/my-notifications.component';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { GlobalFacade } from '../../../core/store/global.facade';
import { PanelHistoryService } from '../../services/panel-history.service';
import { UserUiService } from '../../services/user-ui.service';
import { userRoleDisplay } from '../../utils/user-role-display.util';
import { DialogService, UNSAVED_CHANGES_DIALOG } from '../dialog/dialog.service';
import { IconComponent } from '../icon/icon.component';
import { SpinnerComponent } from '../spinner/spinner.component';
import { UserAvatarComponent } from '../user-avatar/user-avatar.component';
import { MyProfileAppearanceComponent } from './my-profile-appearance.component';
import { MyProfileDataComponent } from './my-profile-data.component';
import { MyProfilePanelComponent } from './my-profile-panel.component';
import { MyProfilePrintingComponent } from './my-profile-printing.component';
import { MyProfileReadingComponent } from './my-profile-reading.component';
import { MyProfileSecurityComponent } from './my-profile-security.component';
import { MyProfileStartMenuComponent } from './my-profile-start-menu.component';
import { MY_PROFILE_PATH, panelRootOf, resolveMyProfileSection, visibleMyProfileSections } from './my-profile-sections';

/** What a section tells the page before the person leaves it. */
export interface MyProfileSectionBody {
  hasUnsavedChanges(): boolean;
}

/** From here the list of sections and the open one are side by side. */
const WIDE_SCREEN = '(min-width: 1024px)';

/**
 * QUI-1394 · «Mi perfil»: everything of the signed-in person in one page, with
 * a link per section. On a computer the sections stay on the left; on a phone
 * or a tablet they are a list that opens each one.
 */
@Component({
  selector: 'app-my-profile-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    NgTemplateOutlet,
    RouterLink,
    IconComponent,
    SpinnerComponent,
    UserAvatarComponent,
    MyProfileDataComponent,
    MyProfileSecurityComponent,
    MyProfileAppearanceComponent,
    MyProfileStartMenuComponent,
    MyProfilePanelComponent,
    MyProfileReadingComponent,
    MyProfilePrintingComponent,
    MyNotificationsComponent,
    MyAttendanceComponent,
  ],
  host: { class: 'block w-full', '(window:beforeunload)': 'warnOnUnload($event)' },
  template: `
    <div class="mx-auto w-full max-w-6xl px-2 py-4 md:px-0 md:py-6">
      <div class="grid items-start gap-6 lg:grid-cols-[15rem_minmax(0,1fr)]">
        @if (wide() || !section()) {
          <nav
            aria-label="Secciones de Mi perfil"
            class="flex flex-col gap-4 lg:sticky lg:top-4 lg:gap-0 lg:rounded-2xl lg:border lg:border-border lg:bg-surface lg:p-3 lg:shadow-sm"
          >
            <button
              type="button"
              class="inline-flex h-11 items-center gap-1 self-start rounded-xl pr-3 text-sm font-semibold text-text-secondary transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              data-testid="my-profile-back"
              (click)="back()"
            >
              <app-icon name="chevron-left" [size]="18" />
              Atrás
            </button>
            <div class="flex flex-col items-center pb-2 text-center lg:pb-4">
              <div class="h-16 w-16 overflow-hidden rounded-full">
                <app-user-avatar
                  class="bg-primary/10 text-2xl font-bold text-primary-on-tint"
                  [src]="person().avatarUrl"
                  [initials]="person().initials"
                  [alt]="person().name"
                  (loadError)="onAvatarError()"
                />
              </div>
              <p class="mt-2 max-w-full truncate text-base font-bold text-text-primary">
                {{ person().name }}
              </p>
              <p class="max-w-full text-xs text-text-secondary">{{ person().role }}</p>
            </div>
            <ul class="space-y-3 lg:space-y-1">
              @for (item of sections(); track item.id) {
                <li
                  class="rounded-2xl border border-border bg-surface shadow-sm lg:rounded-none lg:border-0 lg:bg-transparent lg:shadow-none"
                >
                  <a
                    class="flex min-h-14 items-center gap-3 rounded-2xl px-4 py-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary lg:min-h-11 lg:rounded-xl lg:px-3"
                    [class]="
                      item.id === section()
                        ? 'bg-primary/10 text-primary-on-tint'
                        : 'text-text-secondary hover:bg-primary/5 hover:text-text-primary'
                    "
                    [routerLink]="[base, item.id]"
                    [replaceUrl]="wide()"
                    [attr.aria-current]="item.id === section() ? 'page' : null"
                    [attr.data-testid]="'my-profile-link-' + item.id"
                  >
                    <span
                      class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary-on-tint lg:h-auto lg:w-auto lg:bg-transparent lg:text-inherit"
                    >
                      <app-icon [name]="item.icon" [size]="18" />
                    </span>
                    <span class="min-w-0 flex-1">
                      <span class="block text-sm font-semibold text-text-primary lg:text-inherit">
                        {{ item.label }}
                      </span>
                      <span class="block truncate text-xs text-text-secondary lg:hidden">{{ item.listHint ?? item.hint }}</span>
                    </span>
                    <app-icon class="text-text-secondary lg:hidden" name="chevron-right" [size]="18" />
                  </a>
                </li>
              }
            </ul>
            <hr class="mx-1 my-3 hidden border-border lg:block" />
            <button
              type="button"
              class="flex min-h-14 items-center gap-3 rounded-2xl border border-border bg-surface px-4 text-sm font-semibold text-text-secondary shadow-sm transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary lg:min-h-11 lg:rounded-xl lg:border-0 lg:shadow-none lg:bg-transparent lg:px-3 lg:hover:bg-primary/5"
              data-testid="my-profile-logout"
              (click)="logout()"
            >
              <app-icon name="logout" [size]="18" />
              Cerrar sesión
            </button>
          </nav>
        }

        @if (current(); as open) {
          <section class="min-w-0" aria-labelledby="my-profile-title" [attr.data-section]="open.id">
            <header class="mb-4 flex items-start gap-2">
              @if (!wide()) {
                <button
                  type="button"
                  class="-ml-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-text-secondary transition-colors hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  aria-label="Atrás"
                  data-testid="my-profile-back"
                  (click)="back()"
                >
                  <app-icon name="chevron-left" [size]="22" />
                </button>
              }
              <div class="min-w-0 flex-1">
                <h1 id="my-profile-title" class="text-xl font-bold text-text-primary">{{ open.label }}</h1>
                <p class="text-sm text-text-secondary">{{ open.hint }}</p>
              </div>
              <span
                class="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-primary/10 px-3 py-1 text-xs font-semibold text-primary-on-tint"
              >
                <app-icon name="user" [size]="14" />
                Solo para ti
              </span>
            </header>

            @switch (open.id) {
              @case ('datos') {
                <app-my-profile-data #body />
              }
              @case ('seguridad') {
                <app-my-profile-security #body />
              }
              @case ('notificaciones') {
                <!-- Store module code: loaded only when this section opens. -->
                @defer (on immediate) {
                  <app-my-notifications #body />
                } @placeholder {
                  <ng-container [ngTemplateOutlet]="waiting" />
                }
              }
              @case ('panel') {
                @defer (on immediate) {
                  <app-my-profile-panel #body />
                } @placeholder {
                  <ng-container [ngTemplateOutlet]="waiting" />
                }
              }
              @case ('apariencia') {
                @defer (on immediate) {
                  <!-- These save by themselves, so they stay out of «Guardar cambios». -->
                  <app-my-profile-start-menu class="mb-4 block" />
                  <app-my-profile-reading class="mb-4 block" />
                  <app-my-profile-appearance #body />
                } @placeholder {
                  <ng-container [ngTemplateOutlet]="waiting" />
                }
              }
              @case ('impresion') {
                @defer (on immediate) {
                  <app-my-profile-printing />
                } @placeholder {
                  <ng-container [ngTemplateOutlet]="waiting" />
                }
              }
              @case ('asistencia') {
                @defer (on immediate) {
                  <app-my-attendance />
                } @placeholder {
                  <ng-container [ngTemplateOutlet]="waiting" />
                }
              }
            }
          </section>
        }
      </div>
    </div>

    <ng-template #waiting>
      <div class="flex justify-center p-10"><app-spinner size="md" /></div>
    </ng-template>
  `,
})
export class MyProfilePageComponent {
  private readonly router = inject(Router);
  private readonly authFacade = inject(AuthFacade);
  private readonly globalFacade = inject(GlobalFacade);
  private readonly panelHistory = inject(PanelHistoryService);
  private readonly dialog = inject(DialogService);

  /** The open section, whatever its class: this way `@defer` keeps it lazy. */
  private readonly body = viewChild<MyProfileSectionBody>('body');

  private readonly panelRoot = panelRootOf(this.router.url);
  protected readonly base = `${this.panelRoot}/${MY_PROFILE_PATH}`;

  protected readonly wide = signal(false);
  private readonly requested = toSignal(
    inject(ActivatedRoute).paramMap.pipe(map((params) => params.get('section'))),
    { initialValue: null },
  );

  readonly sections = computed(() =>
    visibleMyProfileSections(
      this.authFacade.userSettings()?.app_type,
      undefined,
      this.authFacade.storeSettings()?.attendance?.enabled === true,
    ),
  );

  /** `null` = only the list (a phone or tablet, without a section in the URL). */
  readonly section = computed(() =>
    this.requested() === null && !this.wide()
      ? null
      : resolveMyProfileSection(this.requested(), this.sections()),
  );
  protected readonly current = computed(() =>
    this.sections().find((item) => item.id === this.section()),
  );

  protected readonly person = computed(() => {
    const user = this.authFacade.user();
    const name = [user?.first_name, user?.last_name].filter(Boolean).join(' ');
    return {
      name: name || user?.email || 'Usuario',
      initials: [user?.first_name, user?.last_name]
        .map((part: string | undefined) => part?.trim().charAt(0).toUpperCase() ?? '')
        .join(''),
      avatarUrl: user?.avatar_url ?? null,
      role: this.roleAndPlace(),
    };
  });

  private avatarRefreshRequested = false;
  /** «Cerrar sesión» already asked: the exit it causes does not ask again. */
  private signingOut = false;

  constructor() {
    const media = window.matchMedia(WIDE_SCREEN);
    const update = () => this.wide.set(media.matches);
    update();
    media.addEventListener('change', update);
    const destroyRef = inject(DestroyRef);
    destroyRef.onDestroy(() => media.removeEventListener('change', update));
    destroyRef.onDestroy(inject(UserUiService).registerLeaveCheck(() => this.canLeave()));
    // On a computer the first section opens by itself. It goes to the URL, so
    // turning the tablet keeps it (and what was typed) instead of the list.
    effect(() => {
      if (!this.wide() || this.requested() !== null) return;
      const section = untracked(this.section);
      if (section) void this.router.navigate([this.base, section], { replaceUrl: true });
    });
  }

  hasUnsavedChanges(): boolean {
    return this.body()?.hasUnsavedChanges() ?? false;
  }

  /** Signed out, or on the way: there is nothing left to save. */
  private wouldLoseChanges(): boolean {
    return !this.signingOut && this.authFacade.isAuthenticated() && this.hasUnsavedChanges();
  }

  /** Guard of the route: also asks when only the section changes. */
  canLeave(): boolean | Promise<boolean> {
    if (!this.wouldLoseChanges()) return true;
    return this.dialog.confirm({
      title: 'Cambios sin guardar',
      message: 'Si sales ahora, se perderán.',
      confirmText: 'Salir sin guardar',
      cancelText: 'Seguir editando',
      confirmVariant: 'danger',
    }, UNSAVED_CHANGES_DIALOG);
  }

  /** Closing or reloading the tab: the browser asks with its own words. */
  protected warnOnUnload(event: BeforeUnloadEvent): void {
    if (!this.wouldLoseChanges()) return;
    event.preventDefault();
    // Older browsers still need a value to show the dialog.
    event.returnValue = '';
  }

  /** «Administrador · Café Central»; the owner and the manager already say where. */
  private roleAndPlace(): string {
    const context = this.globalFacade.userContext();
    const role = userRoleDisplay(context);
    const place = context?.store?.name ?? context?.organization?.name;
    return !place || role.includes(place) || this.panelRoot === '/super-admin' ? role : `${role} · ${place}`;
  }

  protected back(): void {
    this.panelHistory.back(this.wide() || !this.section() ? this.panelRoot : this.base);
  }

  protected async logout(): Promise<void> {
    if (!(await this.canLeave())) return;
    this.signingOut = true;
    this.authFacade.logout();
  }

  /** The signed photo URL expires: ask once for a fresh one. */
  protected onAvatarError(): void {
    if (this.avatarRefreshRequested) return;
    this.avatarRefreshRequested = true;
    this.authFacade.refreshUser();
  }
}
