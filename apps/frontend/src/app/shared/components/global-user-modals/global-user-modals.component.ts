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
    @if (isAvailable()) {
      <!-- Va en la raíz de todas las apps: su código baja solo en los paneles,
           cuando la página ya está quieta o de una vez si la persona la abre. -->
      @defer (when isProfileOpen(); prefetch on idle) {
        @if (isProfileOpen()) {
          <app-my-profile-modal></app-my-profile-modal>
        }
      } @loading (after 150ms) {
        <div class="fixed inset-0 z-[9999] flex items-center justify-center bg-black/40" role="status" aria-label="Cargando">
          <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-white"></div>
        </div>
      }
    }
  `,
})
export class GlobalUserModalsComponent {
  private readonly userUiService = inject(UserUiService);
  private readonly authFacade = inject(AuthFacade);

  /** «Mi perfil» exists here: a signed-in admin panel. */
  readonly isAvailable = computed(
    () =>
      this.authFacade.isAuthenticated() &&
      isMyProfilePath(this.userUiService.currentPath()),
  );

  /** Open while `?mi-perfil=` is in the URL. */
  readonly isProfileOpen = computed(
    () => this.isAvailable() && this.userUiService.isProfileOpen(),
  );
}
