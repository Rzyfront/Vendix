/**
 * QUI-1199 D3 · permissions of Configuración → Plantillas.
 *
 * The module has its own pair of permissions. Every endpoint of the old
 * channel screens (print formats, email library, WhatsApp templates) keeps
 * accepting its old permission OR the new one, so nobody loses access. The
 * new permissions open the three channels, so the migration
 * `20270303090100_templates_unified` derives them only for roles that already
 * held the old equivalent of ALL THREE channels (D90). The seed assigns its
 * roles explicit lists and, when it runs again, only ADDS what
 * `templatesPermissionsImpliedBy` derives for the permissions the role holds
 * (it never revokes what the migration granted); any other role keeps
 * reaching its own channel through the old permission.
 */
export const TEMPLATES_PERMISSIONS = {
  READ: 'store:templates:read',
  MANAGE: 'store:templates:manage',
} as const;

/** Old permissions that let a role manage templates of some channel. */
export const LEGACY_TEMPLATES_MANAGE_PERMISSIONS = [
  'store:settings:update',
  'store:email_templates:write',
  'store:social_sales:manage',
] as const;

/** Old permissions that let a role see templates of some channel. */
export const LEGACY_TEMPLATES_READ_PERMISSIONS = [
  'store:settings:read',
  'store:email_templates:read',
  'store:social_sales:read',
] as const;

/**
 * H7 · Other old permissions that already opened the screen of one channel
 * (print formats API accepted `invoicing:read`, WhatsApp templates accepted
 * `store:crm_campaigns:send`). They open that channel for READING only, never
 * manage, and the migration does not derive the new permissions from them.
 */
export const LEGACY_TEMPLATES_CHANNEL_READ_EXTRAS = {
  print: ['invoicing:read'],
  email: [],
  whatsapp: ['store:crm_campaigns:send'],
} as const;

/**
 * Read access to the module: the new permission or any old read one, and every
 * manage permission too (managing a channel also reads it, r6 H10: a role with
 * only «Gestionar plantillas» could save but not list).
 */
export const TEMPLATES_READ_ANY_OF = [
  TEMPLATES_PERMISSIONS.READ,
  TEMPLATES_PERMISSIONS.MANAGE,
  ...LEGACY_TEMPLATES_READ_PERMISSIONS,
  ...LEGACY_TEMPLATES_MANAGE_PERMISSIONS,
  ...LEGACY_TEMPLATES_CHANNEL_READ_EXTRAS.print,
  ...LEGACY_TEMPLATES_CHANNEL_READ_EXTRAS.whatsapp,
] as const;

/** Old read-level permissions of each channel (managing a channel also reads it). */
const LEGACY_CHANNEL_GROUPS = [
  { read: 'store:settings:read', manage: 'store:settings:update' },
  { read: 'store:email_templates:read', manage: 'store:email_templates:write' },
  { read: 'store:social_sales:read', manage: 'store:social_sales:manage' },
] as const;

/**
 * New permissions a role must hold given the permissions it already has
 * (D90). The new permissions open print, email and WhatsApp together, so a
 * role gets them only when it held the old equivalent of ALL THREE channels:
 * `read` needs the read or manage permission of every channel; `manage` needs
 * the manage permission of every channel (and implies `read`). A role with
 * fewer channels is not granted anything: it keeps entering its own channel
 * through the old permission (OR on every endpoint), so nobody loses access
 * and nobody gains a channel they could not open before.
 */
export function templatesPermissionsImpliedBy(
  held: Iterable<string>,
): Array<(typeof TEMPLATES_PERMISSIONS)[keyof typeof TEMPLATES_PERMISSIONS]> {
  const names = new Set(held);
  const manage = LEGACY_CHANNEL_GROUPS.every((g) => names.has(g.manage));
  const read =
    manage ||
    LEGACY_CHANNEL_GROUPS.every((g) => names.has(g.read) || names.has(g.manage));
  return [
    ...(read ? [TEMPLATES_PERMISSIONS.READ] : []),
    ...(manage ? [TEMPLATES_PERMISSIONS.MANAGE] : []),
  ];
}

/** Write access to the module: the new permission or any old manage one. */
export const TEMPLATES_MANAGE_ANY_OF = [
  TEMPLATES_PERMISSIONS.MANAGE,
  ...LEGACY_TEMPLATES_MANAGE_PERMISSIONS,
] as const;

/**
 * Old permission of each channel (the one its old screen and endpoints
 * require). The module permissions open the three channels and are only
 * derived for roles that held all three old ones (D90); an old permission
 * opens only its own channel, so the facade never shows a channel the role
 * could not open before.
 */
const CHANNEL_LEGACY_PERMISSIONS: Record<
  'print' | 'email' | 'whatsapp',
  { read: readonly string[]; manage: readonly string[] }
> = {
  print: { read: ['store:settings:read', ...LEGACY_TEMPLATES_CHANNEL_READ_EXTRAS.print], manage: ['store:settings:update'] },
  email: { read: ['store:email_templates:read'], manage: ['store:email_templates:write'] },
  whatsapp: {
    read: ['store:social_sales:read', ...LEGACY_TEMPLATES_CHANNEL_READ_EXTRAS.whatsapp],
    manage: ['store:social_sales:manage'],
  },
};

/** Whether `held` permissions open `channel` for reading or managing. */
export function canAccessTemplatesChannel(
  held: readonly string[],
  channel: 'print' | 'email' | 'whatsapp',
  level: 'read' | 'manage',
): boolean {
  const names = new Set(held);
  const legacy = CHANNEL_LEGACY_PERMISSIONS[channel];
  if (names.has(TEMPLATES_PERMISSIONS.MANAGE) || legacy.manage.some((p) => names.has(p))) {
    return true;
  }
  return level === 'read' && (names.has(TEMPLATES_PERMISSIONS.READ) || legacy.read.some((p) => names.has(p)));
}
