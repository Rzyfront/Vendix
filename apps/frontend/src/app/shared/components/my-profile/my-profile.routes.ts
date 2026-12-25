import { inject } from '@angular/core';
import {
  CanActivateChildFn,
  Route,
  Router,
  UrlMatchResult,
  UrlSegment,
} from '@angular/router';

import type { MyProfilePageComponent } from './my-profile-page.component';
import {
  LEGACY_MY_PROFILE_QUERY_PARAM,
  MY_PROFILE_PATH,
  MyProfileSectionId,
  panelRootOf,
  sectionOfLegacyLink,
} from './my-profile-sections';

/**
 * `mi-perfil` and `mi-perfil/<section>` are one route, so changing section
 * keeps the page and only swaps its content.
 */
export function myProfileMatcher(segments: UrlSegment[]): UrlMatchResult | null {
  if (segments[0]?.path !== MY_PROFILE_PATH) return null;
  return {
    consumed: segments,
    posParams: segments[1] ? { section: segments[1] } : {},
  };
}

/**
 * «Mi perfil» inside a panel (child of its layout). It belongs to the person,
 * not to a module: it has no menu entry and asks for no permission. Put it
 * before any `**` route.
 */
export const MY_PROFILE_ROUTE: Route = {
  matcher: myProfileMatcher,
  loadComponent: () =>
    import('./my-profile-page.component').then((m) => m.MyProfilePageComponent),
  // `null` when switching panel: the outlet is taken down before navigating.
  canDeactivate: [(page: MyProfilePageComponent | null) => page?.canLeave() ?? true],
};

/** URL of a section of «Mi perfil» in the panel of the current URL. */
export function myProfileCommands(url: string, section?: MyProfileSectionId): string[] {
  return [panelRootOf(url), MY_PROFILE_PATH, ...(section ? [section] : [])];
}

/** Old links (`/admin/pos?mi-perfil=preferencias`) open their section of the page. */
export const legacyMyProfileLinkGuard: CanActivateChildFn = (_route, state) => {
  const router = inject(Router);
  const raw: unknown = router.parseUrl(state.url).queryParams[LEGACY_MY_PROFILE_QUERY_PARAM];
  if (typeof raw !== 'string') return true;
  return router.createUrlTree(myProfileCommands(state.url, sectionOfLegacyLink(raw)));
};
