import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
} from '@angular/core';
import { Router } from '@angular/router';

import { AiUsageStatusService } from '../../../../../../core/services/ai-usage-status.service';
import { AiUsageSummaryComponent } from '../../../../../../shared/components/ai-usage/ai-usage-summary.component';
import { AnchoredPanelDirective } from '../../../../../../shared/components/hover-card/anchored-panel.directive';
import { UserAvatarComponent } from '../../../../../../shared/components/user-avatar/user-avatar.component';
import {
  UserDropdownComponent,
  UserMenuOption,
} from '../../../../../../shared/components/user-dropdown/user-dropdown.component';
import { VEX_COPY } from '../../vex-copy';

/**
 * QUI-1476 — the panel's user menu at the bottom of the Vex sidebar: same
 * person, photo and actions as `UserDropdownComponent`, with only the options
 * Vex needs and the AI usage on top. `collapsed` leaves just the photo.
 */
@Component({
  selector: 'vendix-vex-user-menu',
  standalone: true,
  imports: [AiUsageSummaryComponent, AnchoredPanelDirective, UserAvatarComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <button
      #trigger
      type="button"
      class="user-trigger flex w-full items-center gap-3 rounded-xl text-left hover:bg-text-primary/5"
      [class]="collapsed() ? 'min-h-10 justify-center' : 'min-h-11 px-1.5 py-1'"
      [attr.aria-label]="collapsed() ? copy.user_menu(person().name) : null"
      [attr.title]="collapsed() ? person().name : null"
      [attr.aria-expanded]="isOpen()"
      data-testid="vex-user-trigger"
      (click)="toggleDropdown()"
    >
      <span
        class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary"
        [class]="isOpen() ? 'ring-2 ring-primary/25' : ''"
      >
        <app-user-avatar
          [src]="person().avatarUrl"
          [initials]="person().initials"
          [alt]="person().name"
          (loadError)="onAvatarError()"
        />
      </span>
      @if (!collapsed()) {
        <span class="min-w-0">
          <span class="block truncate text-sm font-medium">{{ person().name }}</span>
          @if (auth.userStoreName(); as store_name) {
            <span class="block truncate text-xs text-text-secondary">{{ store_name }}</span>
          }
        </span>
      }
    </button>
    @if (isOpen()) {
      <div
        [appAnchoredPanel]="trigger"
        [placement]="collapsed() ? 'beside-end' : 'above-start'"
        class="dropdown-menu floating-panel w-56 rounded-2xl border border-border bg-surface p-1.5 text-text-primary shadow-lg"
        role="group"
        [attr.aria-label]="copy.user_menu(person().name)"
        data-testid="vex-user-menu"
        (click)="onMenuClick($event)"
      >
        <app-ai-usage-summary mode="mini" class="px-2 pb-3 pt-1.5" />
        <div class="mb-1 border-t border-border"></div>
        @for (option of vexOptions(); track option.label) {
          <button
            type="button"
            class="flex min-h-9 w-full items-center rounded-md px-2 text-left text-sm hover:bg-text-primary/5"
            [class.text-error]="option.type === 'danger'"
            (click)="handleOptionClick(option)"
          >
            {{ option.label }}
          </button>
        }
      </div>
    }
  `,
})
export class VexUserMenuComponent extends UserDropdownComponent {
  protected readonly copy = VEX_COPY.chats;
  protected readonly auth = this.authFacade;
  private readonly router = inject(Router);
  private readonly usage = inject(AiUsageStatusService);

  readonly collapsed = input(false);

  /** `user` reads the session; the signal repaints it when the session changes. */
  protected readonly person = computed(() => {
    this.authFacade.user();
    return this.user;
  });

  protected readonly vexOptions = computed<UserMenuOption[]>(() => [
    { label: 'Mi perfil', icon: 'user', action: () => this.goToProfile() },
    { label: 'Apariencia', icon: 'palette', action: () => this.goToProfile('apariencia') },
    ...(this.usage.canManagePlan()
      ? [
          {
            label: 'Mi suscripción',
            icon: 'credit-card',
            action: () => void this.router.navigateByUrl('/admin/subscription'),
          },
        ]
      : []),
    { label: 'Cerrar sesión', icon: 'logout', action: () => void this.logout(), type: 'danger' },
  ]);

  /** The panel header already syncs the account when it opens; Vex does not need to. */
  override ngOnInit(): void {}

  protected onMenuClick(event: Event): void {
    if ((event.target as Element).closest('a')) this.isOpen.set(false);
  }
}
