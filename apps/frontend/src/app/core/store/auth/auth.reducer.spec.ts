import { DEFAULT_READING_PREFERENCES } from '../../../shared/utils/panel-reading.util';
import * as AuthActions from './auth.actions';
import { authReducer, initialAuthState } from './auth.reducer';

describe('authReducer updateUserSettingsSuccess (QUI-998)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  const switched = {
    ...initialAuthState,
    user: { id: 1 } as any,
    tokens: { access_token: 'a', refresh_token: 'r' } as any,
    user_settings: { app_type: 'STORE_ADMIN', config: { panel_ui: {} } },
  };

  it('keeps the switched STORE_ADMIN environment when the server answers ORG_ADMIN', () => {
    const next = authReducer(
      switched,
      AuthActions.updateUserSettingsSuccess({
        user_settings: { app_type: 'ORG_ADMIN', config: { panel_ui: { STORE_ADMIN: { x: true } } } },
      }),
    );
    expect(next.user_settings.app_type).toBe('STORE_ADMIN');
    expect(next.user_settings.config.panel_ui.STORE_ADMIN.x).toBe(true);
    expect(localStorage.getItem('vendix_user_environment')).toBe('STORE_ADMIN');
  });

  it('uses the server settings when the store has no active app_type', () => {
    const next = authReducer(
      { ...switched, user_settings: null },
      AuthActions.updateUserSettingsSuccess({ user_settings: { app_type: 'ORG_ADMIN' } }),
    );
    expect(next.user_settings.app_type).toBe('ORG_ADMIN');
  });
});

describe('authReducer readingPreferencesSynced (QUI-1395)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  const reading = { ...DEFAULT_READING_PREFERENCES, page_size: 50 as const };

  it('cambia solo lectura y queda para la próxima recarga', () => {
    const next = authReducer(
      {
        ...initialAuthState,
        user: { id: 1 } as any,
        tokens: { access_token: 'a', refresh_token: 'r' } as any,
        user_settings: { app_type: 'STORE_ADMIN', config: { panel_ui: { x: 1 } } },
      },
      AuthActions.readingPreferencesSynced({ reading }),
    );
    const expected = { app_type: 'STORE_ADMIN', config: { panel_ui: { x: 1 }, reading } };
    expect(next.user_settings).toEqual(expected);
    expect(JSON.parse(localStorage.getItem('vendix_auth_state')!).user_settings).toEqual(expected);
  });

  it('sin sesión no hace nada', () => {
    expect(authReducer(initialAuthState, AuthActions.readingPreferencesSynced({ reading }))).toBe(initialAuthState);
  });
});

describe('authReducer startMenuSynced (QUI-1395)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  const preference = { home: '/admin/pos', favorites: ['/admin/products'] };

  it('cambia solo inicio y favoritos, y queda guardado en la sesión', () => {
    const next = authReducer(
      {
        ...initialAuthState,
        user: { id: 1 } as any,
        tokens: { access_token: 'a', refresh_token: 'r' } as any,
        user_settings: { app_type: 'STORE_ADMIN', config: { panel_ui: { x: 1 } } },
      },
      AuthActions.startMenuSynced({ preference }),
    );
    const expected = {
      app_type: 'STORE_ADMIN',
      config: { panel_ui: { x: 1 }, start_menu: { STORE_ADMIN: preference } },
    };
    expect(next.user_settings).toEqual(expected);
    expect(JSON.parse(localStorage.getItem('vendix_auth_state')!).user_settings).toEqual(expected);
  });

  it('sin sesión no hace nada', () => {
    expect(authReducer(initialAuthState, AuthActions.startMenuSynced({ preference }))).toBe(initialAuthState);
  });
});

/**
 * QUI-1003 — el slug de la tienda vive en el snapshot de sesión en dos sitios:
 * `user.store` (sidebar del panel de tienda) y `user.stores[]` («Cambiar a
 * tienda» del menú de usuario). El cambio de entorno busca la tienda por slug,
 * así que tras editarlo ambos deben quedar con el nuevo.
 */
describe('authReducer updateStoreSlug (QUI-1003)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  const session = {
    ...initialAuthState,
    user: {
      id: 1,
      store: { id: 7, slug: 'tienda-norte', name: 'Tienda Norte' },
      stores: [
        { id: 7, slug: 'tienda-norte', name: 'Tienda Norte' },
        { id: 9, slug: 'tienda-sur', name: 'Tienda Sur' },
      ],
    } as any,
    tokens: { access_token: 'a', refresh_token: 'r' } as any,
  };

  it('una tienda ajena al snapshot es un no-op y no persiste nada', () => {
    const next = authReducer(
      session,
      AuthActions.updateStoreSlug({ slug: 'otra', store_id: 42 }),
    );

    expect(next).toBe(session);
    expect(localStorage.getItem('vendix_auth_state')).toBeNull();
  });

  it('la tienda de la sesión: parcha user.store y su entrada de user.stores', () => {
    const next = authReducer(
      session,
      AuthActions.updateStoreSlug({ slug: 'norte-centro', store_id: 7 }),
    );
    const user = next.user as any;

    expect(user.store.slug).toBe('norte-centro');
    expect(user.stores.map((s: any) => s.slug)).toEqual([
      'norte-centro',
      'tienda-sur',
    ]);
  });

  it('sin store_id (Configuración → General) usa la tienda de la sesión', () => {
    const next = authReducer(
      session,
      AuthActions.updateStoreSlug({ slug: 'norte-centro' }),
    );
    const user = next.user as any;

    expect(user.store.slug).toBe('norte-centro');
    expect(user.stores[0].slug).toBe('norte-centro');
    expect(user.stores[1].slug).toBe('tienda-sur');
  });

  it('otra tienda de la organización: parcha sólo su entrada de user.stores', () => {
    const next = authReducer(
      session,
      AuthActions.updateStoreSlug({ slug: 'sur-nuevo', store_id: 9 }),
    );
    const user = next.user as any;

    expect(user.store.slug).toBe('tienda-norte');
    expect(user.stores.map((s: any) => s.slug)).toEqual([
      'tienda-norte',
      'sur-nuevo',
    ]);
  });

  it('persiste el slug nuevo para que sobreviva a la recarga', () => {
    authReducer(
      session,
      AuthActions.updateStoreSlug({ slug: 'sur-nuevo', store_id: 9 }),
    );

    const saved = JSON.parse(localStorage.getItem('vendix_auth_state')!);
    expect(saved.user.stores[1].slug).toBe('sur-nuevo');
    expect(saved.user.store.slug).toBe('tienda-norte');
  });
});

describe('authReducer · asistencia de la tienda (QUI-1375)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  const tokens = { access_token: 'a', refresh_token: 'r' };
  const on = {
    ...initialAuthState,
    store_settings: { general: { name: 'Norte' }, attendance: { enabled: true } } as any,
  };

  it('guardar otra sección no la apaga', () => {
    const next = authReducer(
      on,
      AuthActions.updateStoreSettingsSuccess({ store_settings: { general: { name: 'Sur' } } as any }),
    );
    expect(next.store_settings).toEqual({ general: { name: 'Sur' }, attendance: { enabled: true } } as any);
  });

  it('la renovación del token la apaga y la enciende, sin tocar los ajustes si no cambió', () => {
    const same = authReducer(on, AuthActions.refreshTokenSuccess({ tokens, attendance_enabled: true }));
    expect(same.store_settings).toBe(on.store_settings);
    const older = authReducer(on, AuthActions.refreshTokenSuccess({ tokens }));
    expect(older.store_settings).toBe(on.store_settings);
    const off = authReducer(on, AuthActions.refreshTokenSuccess({ tokens, attendance_enabled: false }));
    expect(off.store_settings?.attendance?.enabled).toBeFalse();
    const again = authReducer(off, AuthActions.refreshTokenSuccess({ tokens, attendance_enabled: true }));
    expect(again.store_settings?.attendance?.enabled).toBeTrue();
  });
});

describe('authReducer · orden del menú de la tienda en la renovación (QUI-1392)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  const tokens = { access_token: 'a', refresh_token: 'r' };
  const order = (modules: string[]) => ({ STORE_ADMIN: { modules, submodules: {} } });
  const session = {
    ...initialAuthState,
    store_settings: { general: { name: 'Norte' }, panel_order: order(['pos']) } as any,
  };
  const renew = (panel_order?: ReturnType<typeof order> | null) =>
    authReducer(session, AuthActions.refreshTokenSuccess({ tokens, panel_order })).store_settings;

  it('trae el orden nuevo y lo quita si la tienda volvió al recomendado', () => {
    expect(renew(order(['products']))).toEqual({
      general: { name: 'Norte' },
      panel_order: order(['products']),
    } as any);
    expect(renew(null)?.panel_order).toBeUndefined();
    expect(renew(null)?.general?.name).toBe('Norte');
  });

  it('no toca los ajustes si no cambió o si el servidor no lo manda', () => {
    expect(renew(order(['pos']))).toBe(session.store_settings);
    expect(renew(undefined)).toBe(session.store_settings);
  });
});

describe('authReducer · voz de la tienda en otro equipo (QUI-1466)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  const tokens = { access_token: 'a', refresh_token: 'r' };
  const session = {
    ...initialAuthState,
    user: { id: 1 },
    tokens,
    store_settings: { general: { name: 'Norte' }, voice: { default_mode: 'vendix' } } as any,
  };
  const expected = { general: { name: 'Norte' }, voice: { default_mode: 'device' } };
  const saved = () => JSON.parse(localStorage.getItem('vendix_auth_state')!).store_settings;

  it('la renovación trae la voz gratis y queda guardada para cuando recargue', () => {
    const next = authReducer(session, AuthActions.refreshTokenSuccess({ tokens, voice_mode: 'device' }));
    expect(next.store_settings).toEqual(expected);
    expect(saved()).toEqual(expected);
  });

  it('no toca los ajustes si no cambió o si el servidor no la manda', () => {
    for (const voice_mode of ['vendix', undefined] as const) {
      const next = authReducer(session, AuthActions.refreshTokenSuccess({ tokens, voice_mode }));
      expect(next.store_settings).toBe(session.store_settings);
    }
  });

  it('la que lee el tablero de cocina también queda guardada', () => {
    const next = authReducer(session, AuthActions.storeVoiceModeSynced({ voice_mode: 'device' }));
    expect(next.store_settings).toEqual(expected);
    expect(saved()).toEqual(expected);
    expect(authReducer(next, AuthActions.storeVoiceModeSynced({ voice_mode: 'device' }))).toBe(next);
  });
});

describe('authReducer · envío a cocina en un equipo ya abierto (QUI-1484)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  const off = { kitchen_mode: 'physical', tables_auto_fire_on_add: false, kitchen_auto_fire: { enabled: false } } as const;
  const on = { ...off, tables_auto_fire_on_add: true, kitchen_auto_fire: { enabled: true } } as const;
  const session = {
    ...initialAuthState,
    user: { id: 1 },
    tokens: { access_token: 'a', refresh_token: 'r' },
    store_settings: { general: { name: 'Norte' }, restaurant: { ...off, auto_delivery: true } } as any,
  };

  it('aplica lo nuevo sin tocar los demás ajustes y queda guardado para cuando recargue', () => {
    const next = authReducer(session, AuthActions.storeKitchenSettingsSynced({ kitchen: on }));
    const expected = { general: { name: 'Norte' }, restaurant: { ...on, auto_delivery: true } } as any;
    expect(next.store_settings).toEqual(expected);
    expect(JSON.parse(localStorage.getItem('vendix_auth_state')!).store_settings).toEqual(expected);
  });

  it('si nada cambió no toca los ajustes', () => {
    expect(authReducer(session, AuthActions.storeKitchenSettingsSynced({ kitchen: off }))).toBe(session);
  });
});

describe('authReducer panelOrderSynced (QUI-1392)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('cambia solo el orden propio y lo quita al volver al de la tienda', () => {
    const panel_order = { STORE_ADMIN: { modules: ['pos'], submodules: {} } };
    const config = { panel_ui: { STORE_ADMIN: { pos: true } } };
    const session = { ...initialAuthState, user_settings: { app_type: 'STORE_ADMIN', config } };

    const ordered = authReducer(session, AuthActions.panelOrderSynced({ panel_order }));
    expect(ordered.user_settings).toEqual({ app_type: 'STORE_ADMIN', config: { ...config, panel_order } });

    const back = authReducer(ordered, AuthActions.panelOrderSynced({ panel_order: null }));
    expect(back.user_settings.config).toEqual(config);
  });
});

describe('authReducer panelHiddenSynced (QUI-1392)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('cambia solo lo que la persona ocultó, no lo que tiene habilitado', () => {
    const panel_hidden = { STORE_ADMIN: { modules: ['pos'], submodules: {} } };
    const config = { panel_ui: { STORE_ADMIN: { pos: true } } };
    const session = { ...initialAuthState, user_settings: { app_type: 'STORE_ADMIN', config } };

    const hidden = authReducer(session, AuthActions.panelHiddenSynced({ panel_hidden }));
    expect(hidden.user_settings.config).toEqual({ ...config, panel_hidden });

    const back = authReducer(hidden, AuthActions.panelHiddenSynced({ panel_hidden: null }));
    expect(back.user_settings.config).toEqual(config);
  });
});
