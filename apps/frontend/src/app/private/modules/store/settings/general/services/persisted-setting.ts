/**
 * QUI-1196 · A value the server already saved in the store settings (a
 * notice flow switch or parameter bound to a setting, D3), written into the
 * page copy without marking it pending. Pure, so it is tested without a browser.
 */

/** `<section>.<field>` of `store_settings.settings`; anything else is ignored. */
export function persistedSettingPath(path: string): { section: string; field: string } | null {
  const [section, field, ...rest] = path.split('.');
  return section && field && !rest.length ? { section, field } : null;
}

/** `settings` with `section.field = value`, every other key of the section kept. */
export function withPersistedSetting<T extends object>(
  settings: T,
  section: string,
  field: string,
  value: unknown,
): T {
  const current = (settings as Record<string, unknown>)[section];
  const fields = current && typeof current === 'object' ? (current as Record<string, unknown>) : {};
  return { ...settings, [section]: { ...fields, [field]: value } };
}
