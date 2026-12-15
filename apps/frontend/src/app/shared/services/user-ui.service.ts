import { Injectable, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router } from '@angular/router';
import { filter, map } from 'rxjs';

import {
  MY_PROFILE_QUERY_PARAM,
  MyProfileSectionId,
} from '../components/my-profile/my-profile-sections';

/**
 * Open/close state of «Mi perfil». The URL is the source of truth: the view is
 * open while `?mi-perfil=<section>` is present, so the active tab survives a
 * reload, can be linked, and the browser back button closes it.
 */
@Injectable({
  providedIn: 'root',
})
export class UserUiService {
  private readonly router = inject(Router);

  private readonly currentUrl = toSignal(
    this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
      map((event) => event.urlAfterRedirects),
    ),
    { initialValue: this.router.url },
  );

  /** Raw `?mi-perfil=` value, `null` when «Mi perfil» is closed. */
  readonly requestedSection = computed<string | null>(() => {
    const tree = this.router.parseUrl(this.currentUrl());
    const value = tree.queryParams[MY_PROFILE_QUERY_PARAM];
    return typeof value === 'string' ? value : null;
  });

  /** Path of the current URL, without query params or fragment. */
  readonly currentPath = computed<string>(() => {
    const url = this.currentUrl();
    return url.split(/[?#]/)[0];
  });

  readonly isProfileOpen = computed(() => this.requestedSection() !== null);

  /** Opens «Mi perfil» on the given section (Perfil by default). */
  openProfile(section: MyProfileSectionId = 'perfil'): void {
    this.setSection(section, false);
  }

  /** Switches the active tab without adding a history entry per tab. */
  selectSection(section: MyProfileSectionId): void {
    this.setSection(section, true);
  }

  closeProfile(): void {
    if (!this.isProfileOpen()) return;
    this.router.navigate([], {
      queryParams: { [MY_PROFILE_QUERY_PARAM]: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  /** Former «Configuración de usuario»: now the Preferencias section. */
  openSettings(): void {
    this.openProfile('preferencias');
  }

  private setSection(section: MyProfileSectionId, replaceUrl: boolean): void {
    this.router.navigate([], {
      queryParams: { [MY_PROFILE_QUERY_PARAM]: section },
      queryParamsHandling: 'merge',
      replaceUrl,
    });
  }
}
