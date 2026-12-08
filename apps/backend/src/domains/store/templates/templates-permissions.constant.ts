/**
 * QUI-1199 D3 · permissions of Configuración → Plantillas.
 *
 * The module has its own pair of permissions. Every endpoint of the old
 * channel screens (print formats, email library, WhatsApp templates) keeps
 * accepting its old permission OR the new one, and the migration
 * `20270303090000_templates_unified` grants the new ones to every role that
 * already held an old one, so nobody loses access.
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

/** Read access to the module: the new permission or any old read one. */
export const TEMPLATES_READ_ANY_OF = [
  TEMPLATES_PERMISSIONS.READ,
  ...LEGACY_TEMPLATES_READ_PERMISSIONS,
] as const;

/**
 * New permissions a role must hold given the permissions it already has:
 * an old read permission implies `read`; an old manage permission implies
 * `manage` and `read` (managing a template requires seeing it).
 */
export function templatesPermissionsImpliedBy(
  held: Iterable<string>,
): Array<(typeof TEMPLATES_PERMISSIONS)[keyof typeof TEMPLATES_PERMISSIONS]> {
  const names = new Set(held);
  const manage = LEGACY_TEMPLATES_MANAGE_PERMISSIONS.some((p) => names.has(p));
  const read =
    manage || LEGACY_TEMPLATES_READ_PERMISSIONS.some((p) => names.has(p));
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
 * require). The module permissions open the three channels; an old one opens
 * only its own channel, so the facade never shows a channel the role could
 * not open before.
 */
const CHANNEL_LEGACY_PERMISSIONS: Record<
  'print' | 'email' | 'whatsapp',
  { read: readonly string[]; manage: readonly string[] }
> = {
  print: { read: ['store:settings:read'], manage: ['store:settings:update'] },
  email: { read: ['store:email_templates:read'], manage: ['store:email_templates:write'] },
  whatsapp: { read: ['store:social_sales:read'], manage: ['store:social_sales:manage'] },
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
