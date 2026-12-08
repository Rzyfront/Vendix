/**
 * Emitted after the store settings JSON is saved (PATCH, reset to defaults,
 * template). Consumers that cache values read from it drop their copy: the
 * notice flows gate caches the default sound and the bound switches
 * (QUI-1196 r1 H5).
 */
export const STORE_SETTINGS_UPDATED_EVENT = 'store_settings.updated';

export interface StoreSettingsUpdatedEvent {
  store_id: number;
}
