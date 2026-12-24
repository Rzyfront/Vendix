/**
 * «Mi perfil»: the single place for everything about the signed-in user.
 *
 * Adding a user setting = adding one entry to `MY_PROFILE_SECTIONS` (and its
 * body in `MyProfileModalComponent`), never a new option in the user menu.
 */

/** Query param that opens «Mi perfil» on top of any admin URL and names the tab. */
export const MY_PROFILE_QUERY_PARAM = 'mi-perfil';

export type MyProfileSectionId =
  | 'perfil'
  | 'mis-modulos'
  | 'asistencia'
  | 'notificaciones'
  | 'preferencias';

/**
 * «Mis módulos» (order/hide the modules the admin granted) is QUI-1213 layer 2.
 * The tab is declared but stays hidden until that work ships and flips this flag.
 */
export const MY_MODULES_SECTION_ENABLED = false;

export interface MyProfileSection {
  id: MyProfileSectionId;
  label: string;
  icon: string;
  /** `false` keeps the section out of the tabs and out of the URL. */
  enabled: boolean;
  /** When set, the section only shows in these app types (e.g. store-only pages). */
  appTypes?: readonly string[];
  /** QUI-1375 · Only where the store keeps attendance. */
  needsAttendance?: boolean;
}

export const DEFAULT_MY_PROFILE_SECTION: MyProfileSectionId = 'perfil';

export const MY_PROFILE_SECTIONS: readonly MyProfileSection[] = [
  { id: 'perfil', label: 'Perfil', icon: 'user', enabled: true },
  {
    id: 'mis-modulos',
    label: 'Mis módulos',
    icon: 'layout-grid',
    enabled: MY_MODULES_SECTION_ENABLED,
  },
  {
    id: 'asistencia',
    label: 'Mi asistencia',
    icon: 'calendar-check',
    enabled: true,
    appTypes: ['STORE_ADMIN'],
    needsAttendance: true,
  },
  {
    id: 'notificaciones',
    label: 'Notificaciones',
    icon: 'bell',
    enabled: true,
    // The notification preferences API lives in the store domain.
    appTypes: ['STORE_ADMIN'],
  },
  {
    id: 'preferencias',
    label: 'Preferencias',
    icon: 'settings',
    enabled: true,
  },
];

/** Sections the current user can see, in display order. */
export function visibleMyProfileSections(
  appType: string | null | undefined,
  sections: readonly MyProfileSection[] = MY_PROFILE_SECTIONS,
  attendance = false,
): MyProfileSection[] {
  return sections.filter(
    (section) =>
      section.enabled &&
      (!section.needsAttendance || attendance) &&
      (!section.appTypes || (!!appType && section.appTypes.includes(appType))),
  );
}

/**
 * Maps a raw `?mi-perfil=` value to a visible section. Unknown, hidden or empty
 * values fall back to the first visible section (Perfil).
 */
export function resolveMyProfileSection(
  raw: string | null | undefined,
  visible: readonly MyProfileSection[],
): MyProfileSectionId {
  const match = visible.find((section) => section.id === raw);
  return match?.id ?? visible[0]?.id ?? DEFAULT_MY_PROFILE_SECTION;
}
