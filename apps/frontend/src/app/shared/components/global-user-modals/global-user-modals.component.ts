import { Component, computed, inject } from '@angular/core';

import { MyProfileModalComponent } from '../my-profile/my-profile-modal.component';
import { UserUiService } from '../../services/user-ui.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';

/** Panels where «Mi perfil» exists (the storefront has its own customer account). */
const MY_PROFILE_PATH_PREFIXES = ['/admin', '/super-admin'];

export function isMyProfilePath(path: string): boolean {
  return MY_PROFILE_PATH_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

@Component({
  selector: 'app-global-user-modals',
  standalone: true,
  imports: [MyProfileModalComponent],
  template: `
    @if (isProfileOpen()) {
      <!-- Va en la raíz de todas las apps: su código baja solo al abrirla. -->
      @defer (on immediate) {
        <app-my-profile-modal></app-my-profile-modal>
      }
    }
  `,
})
export class GlobalUserModalsComponent {
  private readonly userUiService = inject(UserUiService);
  private readonly authFacade = inject(AuthFacade);

  /** Open while `?mi-perfil=` is in the URL of a signed-in admin panel. */
  readonly isProfileOpen = computed(
    () =>
      this.userUiService.isProfileOpen() &&
      this.authFacade.isAuthenticated() &&
      isMyProfilePath(this.userUiService.currentPath()),
  );
}
