import { Injectable, inject } from '@angular/core';
import { Router } from '@angular/router';

import type { MyProfileSectionId } from '../components/my-profile/my-profile-sections';
import { myProfileCommands } from '../components/my-profile/my-profile.routes';

type LeaveCheck = () => boolean | Promise<boolean>;

/** Opens «Mi perfil» from anywhere in the panel the person is in. */
@Injectable({
  providedIn: 'root',
})
export class UserUiService {
  private readonly router = inject(Router);
  private leaveCheck: LeaveCheck | null = null;

  /** Without a section: the list of sections on a phone, Mis datos on a computer. */
  openProfile(section?: MyProfileSectionId): void {
    const commands = myProfileCommands(this.router.url, section);
    // Already in «Mi perfil»: it is a change of section, not one more step for «Atrás».
    const replaceUrl = this.router.url.startsWith(myProfileCommands(this.router.url).join('/'));
    void this.router.navigate(commands, { replaceUrl });
  }

  /**
   * «Mi perfil» says how to ask about unsaved changes while it is open. Returns
   * how to remove it.
   */
  registerLeaveCheck(check: LeaveCheck): () => void {
    this.leaveCheck = check;
    return () => {
      if (this.leaveCheck === check) this.leaveCheck = null;
    };
  }

  /** Ask before an exit that no route guard sees: another panel, signing out. */
  async canLeave(): Promise<boolean> {
    return (await this.leaveCheck?.()) ?? true;
  }
}
