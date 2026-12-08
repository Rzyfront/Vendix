/**
 * QUI-1199 · Configuración → Plantillas: one module for print, email and
 * WhatsApp templates. Routes, panel_ui keys and permissions live here so the
 * routes, the sidebar, the panel filter and the template selectors share them.
 */

export type TemplatesChannel = 'print' | 'email' | 'whatsapp';

/** Tab order of the module (S4.1). */
export const TEMPLATES_CHANNELS: readonly TemplatesChannel[] = ['print', 'email', 'whatsapp'];

export const TEMPLATES_ROUTE = '/admin/settings/templates';

/** Where the print formats are edited, as the menu names it (r6 H11: the old «Hub» no longer exists). */
export const PRINT_FORMATS_MENU_PATH = 'Configuración → Plantillas → Formatos de impresión';

/** Absolute URL of a channel tab, or of one of its templates (`'new'` opens a blank one). */
export function templatesUrl(channel: TemplatesChannel, id?: number | string | null): string {
  const base = `${TEMPLATES_ROUTE}/${channel}`;
  return id === null || id === undefined || id === '' ? base : `${base}/${id}`;
}

/**
 * QUI-1199 (P9): editor of a print format (`<format_type>`) or of a library
 * template (`lib:<id>`, the facade ref) — `print/:formatType` or `print/library/:id`.
 */
export function printTemplateEditorUrl(ref: string): string {
  return ref.startsWith('lib:') ? templatesUrl('print', `library/${ref.slice(4)}`) : templatesUrl('print', ref);
}

/** panel_ui key of the module entry (D4), opt-out. */
export const TEMPLATES_PANEL_KEY = 'settings_templates';

/**
 * Sidebar path of the entry each tab replaces (D4), one level per item (group,
 * entry) with the panel_ui keys of that level (any of them): «Formatos de
 * Impresión» (Configuración is audit-only, so only the entry counts),
 * Marketing → «Plantillas de correo» and Clientes → «Plantillas WhatsApp». A
 * tab shows when that entry would have shown, so a store or a user that hid
 * an entry (or its group) keeps the tab hidden, and the module hides when the
 * three are hidden.
 */
export const TEMPLATES_LEGACY_PANEL_PATHS: Readonly<
  Record<TemplatesChannel, readonly (readonly string[])[]>
> = {
  print: [['settings_print_formats', 'settings_general', 'settings']],
  email: [['marketing'], ['marketing_email_templates']],
  whatsapp: [['customers'], ['customers_segments']],
};

/** Write permission of each channel (D3, D42). */
export const TEMPLATES_MANAGE_PERMISSIONS: Readonly<Record<TemplatesChannel, readonly string[]>> = {
  print: ['store:templates:manage', 'store:settings:update'],
  email: ['store:templates:manage', 'store:email_templates:write'],
  whatsapp: ['store:templates:manage', 'store:social_sales:manage'],
};

/**
 * Read permission of each tab (D3, D42): the module permission or the old one
 * of the channel, the same pair its API accepts. H7: the old print API also
 * accepted `invoicing:read` and the WhatsApp one `store:crm_campaigns:send`, so
 * those open the tab for reading too (never for managing). r6 H10: managing a
 * channel also reads it, as the API accepts.
 */
export const TEMPLATES_READ_PERMISSIONS: Readonly<Record<TemplatesChannel, readonly string[]>> = {
  print: ['store:templates:read', 'store:settings:read', 'invoicing:read', ...TEMPLATES_MANAGE_PERMISSIONS.print],
  email: ['store:templates:read', 'store:email_templates:read', ...TEMPLATES_MANAGE_PERMISSIONS.email],
  whatsapp: [
    'store:templates:read',
    'store:social_sales:read',
    'store:crm_campaigns:send',
    ...TEMPLATES_MANAGE_PERMISSIONS.whatsapp,
  ],
};

/** Any permission that opens at least one tab: the sidebar entry's gate. */
export const TEMPLATES_ANY_READ_PERMISSION: readonly string[] = [
  ...new Set(TEMPLATES_CHANNELS.flatMap((channel) => TEMPLATES_READ_PERMISSIONS[channel])),
];

/**
 * QUI-1199 (D14) · Origin of a template save. `vex`: «Aplicar» a Vex
 * proposal, kept in the history as «Diseñada con Vex».
 */
export interface TemplateSaveRequestOptions {
  versionSource?: 'vex';
}

/** Query of a template save (`?version_source=vex`); empty for a manual save. */
export function templateSaveParams(options: TemplateSaveRequestOptions = {}): Record<string, string> {
  return options.versionSource ? { version_source: options.versionSource } : {};
}
