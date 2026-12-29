/**
 * «Mi perfil»: the single place for everything about the signed-in user, a
 * page of its own in every panel (QUI-1394).
 *
 * Adding a user setting = adding one entry to `MY_PROFILE_SECTIONS` (and its
 * body in `MyProfilePageComponent`), never a new option in the user menu.
 * Nothing here may change the store or another person: that is Configuración.
 */

/** URL segment of the page, inside the panel: `/admin/mi-perfil/<section>`. */
export const MY_PROFILE_PATH = 'mi-perfil';

/** Old links opened a window with `?mi-perfil=<section>` on top of any page. */
export const LEGACY_MY_PROFILE_QUERY_PARAM = 'mi-perfil';

export type MyProfileSectionId =
  | 'datos'
  | 'seguridad'
  | 'notificaciones'
  | 'panel'
  | 'apariencia'
  | 'impresion'
  | 'asistencia';

export interface MyProfileSection {
  id: MyProfileSectionId;
  label: string;
  /** One line under the title, and under the name in the phone list. */
  hint: string;
  /** Another line for the phone list, when the title needs its own. */
  listHint?: string;
  icon: string;
  /** `false` keeps the section out of the list and out of the URL. */
  enabled: boolean;
  /** When set, the section only shows in these app types (e.g. store-only pages). */
  appTypes?: readonly string[];
  /** QUI-1375 · Only where the store keeps attendance. */
  needsAttendance?: boolean;
}

export const DEFAULT_MY_PROFILE_SECTION: MyProfileSectionId = 'datos';

export const MY_PROFILE_SECTIONS: readonly MyProfileSection[] = [
  {
    id: 'datos',
    label: 'Mis datos',
    hint: 'Foto, nombre y contacto',
    icon: 'user',
    enabled: true,
  },
  {
    id: 'seguridad',
    label: 'Seguridad',
    hint: 'Contraseña y dispositivos abiertos',
    icon: 'shield',
    enabled: true,
  },
  {
    id: 'notificaciones',
    label: 'Notificaciones',
    hint: 'Qué te avisa Vendix y por dónde',
    listHint: 'Dispositivo, correo y WhatsApp',
    icon: 'bell',
    enabled: true,
    // The notification preferences API lives in the store domain.
    appTypes: ['STORE_ADMIN'],
  },
  {
    id: 'panel',
    label: 'Mi panel',
    hint: 'Tu menú, a tu gusto',
    icon: 'layout-grid',
    enabled: true,
    // Super admin and partners have no menu of their own to arrange.
    appTypes: ['ORG_ADMIN', 'STORE_ADMIN'],
  },
  {
    id: 'apariencia',
    label: 'Apariencia',
    hint: 'Tema, tamaño, lectura, voz y menú',
    icon: 'sun',
    enabled: true,
  },
  {
    id: 'impresion',
    label: 'Impresión',
    hint: 'Dónde sale lo que imprimes en este dispositivo',
    listHint: 'En la tienda, aquí o preguntar',
    icon: 'printer',
    enabled: true,
    appTypes: ['STORE_ADMIN'],
  },
  {
    id: 'asistencia',
    label: 'Mi asistencia',
    hint: 'Tus entradas y salidas',
    icon: 'calendar-check',
    enabled: true,
    appTypes: ['STORE_ADMIN'],
    needsAttendance: true,
  },
];

/** Tabs of the old window whose name changed; the others kept theirs. */
const LEGACY_SECTIONS: Readonly<Record<string, MyProfileSectionId>> = {
  perfil: 'datos',
  preferencias: 'apariencia',
  'mis-modulos': 'panel',
};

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
 * Maps the section of the URL to a visible one. Unknown, hidden or empty
 * values fall back to the first visible section (Mis datos).
 */
export function resolveMyProfileSection(
  raw: string | null | undefined,
  visible: readonly MyProfileSection[],
): MyProfileSectionId {
  const match = visible.find((section) => section.id === raw);
  return match?.id ?? visible[0]?.id ?? DEFAULT_MY_PROFILE_SECTION;
}

/** Section an old `?mi-perfil=` value opens today; unknown values open Mis datos. */
export function sectionOfLegacyLink(raw: string): MyProfileSectionId {
  const id = LEGACY_SECTIONS[raw] ?? raw;
  const known = MY_PROFILE_SECTIONS.find((section) => section.id === id);
  return known?.enabled ? known.id : DEFAULT_MY_PROFILE_SECTION;
}

/** Root of the panel a URL belongs to: every panel but super admin is `/admin`. */
export function panelRootOf(url: string): '/admin' | '/super-admin' {
  return /^\/super-admin(\/|\?|#|$)/.test(url) ? '/super-admin' : '/admin';
}
