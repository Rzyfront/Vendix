import { Injectable, inject } from '@angular/core';
import { Router } from '@angular/router';

import type { MyProfileSectionId } from '../components/my-profile/my-profile-sections';
import { myProfileCommands } from '../components/my-profile/my-profile.routes';

/** Opens «Mi perfil» from anywhere in the panel the person is in. */
@Injectable({
  providedIn: 'root',
})
export class UserUiService {
  private readonly router = inject(Router);

  /** Without a section: the list of sections on a phone, Mis datos on a computer. */
  openProfile(section?: MyProfileSectionId): void {
    void this.router.navigate(myProfileCommands(this.router.url, section));
  }
}
