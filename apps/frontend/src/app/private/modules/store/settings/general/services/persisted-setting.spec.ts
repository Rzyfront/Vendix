import { persistedSettingPath, withPersistedSetting } from './persisted-setting';

// QUI-1196 r3 H14: «Guardar Cambios» must not send back an old value the
// notice flows screen already saved (D3).
describe('persisted setting', () => {
  it('solo acepta <sección>.<campo>', () => {
    expect(persistedSettingPath('notifications.low_stock_alerts')).toEqual({
      section: 'notifications',
      field: 'low_stock_alerts',
    });
    expect(persistedSettingPath('notifications')).toBeNull();
    expect(persistedSettingPath('a.b.c')).toBeNull();
    expect(persistedSettingPath('')).toBeNull();
  });

  it('escribe el campo y conserva el resto de la sección y de los ajustes', () => {
    const settings = {
      notifications: { low_stock_alerts: true, sound_id: 'x' },
      inventory: { low_stock_threshold: 5 },
    };
    const next = withPersistedSetting(settings, 'notifications', 'low_stock_alerts', false);
    expect(next).toEqual({
      notifications: { low_stock_alerts: false, sound_id: 'x' },
      inventory: { low_stock_threshold: 5 },
    });
    expect(settings.notifications.low_stock_alerts).toBe(true);
  });

  it('crea la sección si no existía', () => {
    expect(withPersistedSetting({} as Record<string, unknown>, 'inventory', 'low_stock_threshold', 9)).toEqual({
      inventory: { low_stock_threshold: 9 },
    });
  });
});
