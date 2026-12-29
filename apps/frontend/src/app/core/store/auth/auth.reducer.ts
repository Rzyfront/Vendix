import { createReducer, on } from '@ngrx/store';
import * as AuthActions from './auth.actions';
import {
  extractApiErrorMessage,
  NormalizedApiPayload,
} from '../../utils/api-error-handler';
import { saveAuthState, clearAuthState } from '../persistence';

export interface AuthState {
  user: any | null;
  user_settings: any | null;
  store_settings: any | null;
  default_panel_ui: Record<string, Record<string, boolean>> | null;
  tokens: { access_token: string; refresh_token: string } | null;
  permissions: string[];
  roles: string[];
  loading: boolean;
  error: NormalizedApiPayload | string | null;
  is_authenticated: boolean;
  onboarding_completed: boolean;
  onboarding_current_step?: string;
  onboarding_completed_steps: string[];
  password_reset_email_sent: boolean;
}

export const initialAuthState: AuthState = {
  user: null,
  user_settings: null,
  store_settings: null,
  default_panel_ui: null,
  tokens: null,
  permissions: [],
  roles: [],
  loading: true,
  error: null,
  is_authenticated: false,
  onboarding_completed: false,
  onboarding_completed_steps: [],
  password_reset_email_sent: false,
};

/**
 * QUI-1375 · Guardar otra sección responde sin `attendance` (no vive en el JSON
 * de ajustes): se conserva lo que ya se sabía en vez de apagar la función.
 */
function keepAttendance<T>(current: { attendance?: unknown } | null, next: T): T {
  return next && typeof next === 'object' && !('attendance' in next) && current?.attendance
    ? { ...next, attendance: current.attendance }
    : next;
}

export const authReducer = createReducer(
  initialAuthState,

  on(AuthActions.login, AuthActions.loginCustomer, (state) => ({
    ...state,
    loading: true,
    error: null,
  })),

  on(
    AuthActions.loginSuccess,
    AuthActions.loginCustomerSuccess,
    (state, { user, user_settings, store_settings, default_panel_ui, tokens, permissions, roles }) => {
      const newState = {
        ...state,
        user,
        user_settings,
        store_settings,
        default_panel_ui: default_panel_ui || state.default_panel_ui,
        tokens,
        permissions: permissions || [],
        roles: roles || [],
        loading: false,
        error: null,
        is_authenticated: true,
      };
      // Save to localStorage for persistence
      saveAuthState(newState);
      return newState;
    },
  ),

  on(
    AuthActions.loginFailure,
    AuthActions.loginCustomerFailure,
    (state, { error }) => ({
      ...state,
      loading: false,
      // error may already be normalized by effects, but ensure fallback to string
      error:
        typeof error === 'string'
          ? error
          : (error as NormalizedApiPayload) || extractApiErrorMessage(error),
      is_authenticated: false,
    }),
  ),

  on(AuthActions.logout, (state) => ({
    ...state,
    loading: true,
  })),

  on(AuthActions.logoutSuccess, (state) => {
    // Clear localStorage
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem('vendix_user_environment');
        localStorage.removeItem('vendix_app_config');
        localStorage.removeItem('auth_state');
      }
    } catch (error) {
      console.error('[AuthReducer] Error clearing localStorage:', error);
    }

    return {
      ...initialAuthState,
      loading: false,
    };
  }),

  on(AuthActions.refreshToken, (state) => ({
    ...state,
    loading: true,
  })),

  on(AuthActions.refreshTokenSuccess, (state, { tokens, attendance_enabled, panel_order, voice_mode }) => {
    const settings = state.store_settings;
    // La configuración solo se copia si el dato cambió: quien la lee no se entera de cada renovación.
    const attendanceChanged =
      !!settings &&
      attendance_enabled !== undefined &&
      attendance_enabled !== (settings.attendance?.enabled === true);
    // QUI-1392: la sesión abierta recibe el orden de la tienda sin volver a entrar.
    const orderChanged =
      !!settings &&
      panel_order !== undefined &&
      JSON.stringify(panel_order) !== JSON.stringify(settings.panel_order ?? null);
    // QUI-1466: el equipo que sigue a la tienda cambia de voz sin volver a entrar.
    const voiceChanged = !!settings && !!voice_mode && voice_mode !== settings.voice?.default_mode;
    const newState = {
      ...state,
      ...((attendanceChanged || orderChanged || voiceChanged) && {
        store_settings: {
          ...settings,
          ...(attendanceChanged && { attendance: { enabled: attendance_enabled } }),
          ...(orderChanged && { panel_order: panel_order ?? undefined }),
          ...(voiceChanged && { voice: { ...settings.voice, default_mode: voice_mode } }),
        },
      }),
      tokens,
      loading: false,
      error: null,
    };
    // Save updated tokens to localStorage
    saveAuthState(newState);
    return newState;
  }),

  on(AuthActions.refreshTokenFailure, (state, { error }) => ({
    ...state,
    loading: false,
    error:
      typeof error === 'string'
        ? error
        : (error as NormalizedApiPayload) || extractApiErrorMessage(error),
    is_authenticated: false,
  })),

  on(AuthActions.loadUser, (state) => ({
    ...state,
    loading: true,
  })),

  on(AuthActions.loadUserSuccess, (state, { user }) => ({
    ...state,
    user,
    loading: false,
    error: null,
  })),

  on(AuthActions.loadUserFailure, (state, { error }) => ({
    ...state,
    loading: false,
    error:
      typeof error === 'string'
        ? error
        : (error as NormalizedApiPayload) || extractApiErrorMessage(error),
  })),

  on(AuthActions.updateUser, (state, { user }) => ({
    ...state,
    user,
  })),

  on(AuthActions.refreshUserSuccess, (state, { user }) => {
    const newRoles =
      Array.isArray(user?.roles) && user.roles.length > 0
        ? user.roles
        : state.roles;
    const newState = {
      ...state,
      user,
      roles: newRoles,
      loading: false,
      error: null,
    };
    saveAuthState(newState);
    return newState;
  }),

  on(AuthActions.refreshUserFailure, (state, { error }) => ({
    ...state,
    loading: false,
    error:
      typeof error === 'string'
        ? error
        : (error as NormalizedApiPayload) || extractApiErrorMessage(error),
  })),

  on(AuthActions.clearAuthState, (state) => ({
    ...initialAuthState,
    loading: false,
  })),

  on(AuthActions.setLoading, (state, { loading }) => ({
    ...state,
    loading,
  })),

  on(AuthActions.setError, (state, { error }) => ({
    ...state,
    error,
  })),

  on(
    AuthActions.restoreAuthState,
    (state, { user, user_settings, store_settings, default_panel_ui, tokens, permissions, roles }) => {
      const newState = {
        ...state,
        user,
        user_settings,
        store_settings,
        default_panel_ui: default_panel_ui || state.default_panel_ui,
        tokens,
        permissions: permissions || [],
        roles: roles || [],
        is_authenticated: true,
        loading: false,
        error: null,
      };
      // Save to localStorage to ensure consistency
      saveAuthState(newState);
      return newState;
    },
  ),

  // Forgot Owner Password
  on(AuthActions.forgotOwnerPassword, (state) => ({
    ...state,
    loading: true,
    error: null,
  })),

  on(AuthActions.forgotOwnerPasswordSuccess, (state) => ({
    ...state,
    loading: false,
    error: null,
  })),

  on(AuthActions.forgotOwnerPasswordFailure, (state, { error }) => ({
    ...state,
    loading: false,
    error:
      typeof error === 'string'
        ? error
        : (error as NormalizedApiPayload) || extractApiErrorMessage(error),
  })),

  // Reset Owner Password
  on(AuthActions.resetOwnerPassword, (state) => ({
    ...state,
    loading: true,
    error: null,
  })),

  on(AuthActions.resetOwnerPasswordSuccess, (state) => ({
    ...state,
    loading: false,
    error: null,
  })),

  on(AuthActions.resetOwnerPasswordFailure, (state, { error }) => ({
    ...state,
    loading: false,
    error:
      typeof error === 'string'
        ? error
        : (error as NormalizedApiPayload) || extractApiErrorMessage(error),
  })),

  // Forgot Customer Password
  on(AuthActions.forgotCustomerPassword, (state) => ({
    ...state,
    loading: true,
    error: null,
    password_reset_email_sent: false,
  })),

  on(AuthActions.forgotCustomerPasswordSuccess, (state) => ({
    ...state,
    loading: false,
    password_reset_email_sent: true,
  })),

  on(AuthActions.forgotCustomerPasswordFailure, (state, { error }) => ({
    ...state,
    loading: false,
    error:
      typeof error === 'string'
        ? error
        : (error as NormalizedApiPayload) || extractApiErrorMessage(error),
    password_reset_email_sent: false,
  })),

  // Reset Customer Password
  on(AuthActions.resetCustomerPassword, (state) => ({
    ...state,
    loading: true,
    error: null,
  })),

  on(AuthActions.resetCustomerPasswordSuccess, (state) => ({
    ...state,
    loading: false,
  })),

  on(AuthActions.resetCustomerPasswordFailure, (state, { error }) => ({
    ...state,
    loading: false,
    error:
      typeof error === 'string'
        ? error
        : (error as NormalizedApiPayload) || extractApiErrorMessage(error),
  })),

  on(AuthActions.clearPasswordResetState, (state) => ({
    ...state,
    error: null,
    password_reset_email_sent: false,
  })),

  // Verify Email
  on(AuthActions.verifyEmail, (state) => ({
    ...state,
    loading: true,
    error: null,
  })),

  on(AuthActions.verifyEmailSuccess, (state) => ({
    ...state,
    loading: false,
    error: null,
  })),

  on(AuthActions.verifyEmailFailure, (state, { error }) => ({
    ...state,
    loading: false,
    error:
      typeof error === 'string'
        ? error
        : (error as NormalizedApiPayload) || extractApiErrorMessage(error),
  })),

  // Resend Verification Email
  on(AuthActions.resendVerificationEmail, (state) => ({
    ...state,
    loading: true,
    error: null,
  })),

  on(AuthActions.resendVerificationEmailSuccess, (state) => ({
    ...state,
    loading: false,
    error: null,
  })),

  on(AuthActions.resendVerificationEmailFailure, (state, { error }) => ({
    ...state,
    loading: false,
    error:
      typeof error === 'string'
        ? error
        : (error as NormalizedApiPayload) || extractApiErrorMessage(error),
  })),

  // Register Customer
  on(AuthActions.registerCustomer, (state) => ({
    ...state,
    loading: true,
    error: null,
  })),

  on(
    AuthActions.registerCustomerSuccess,
    (state, { user, user_settings, store_settings, tokens, permissions, roles }) => {
      const newState = {
        ...state,
        user,
        user_settings,
        store_settings,
        tokens,
        permissions: permissions || [],
        roles: roles || [],
        loading: false,
        error: null,
        is_authenticated: true,
      };
      // Save to localStorage for persistence
      saveAuthState(newState);
      return newState;
    },
  ),

  on(AuthActions.registerCustomerFailure, (state, { error }) => ({
    ...state,
    loading: false,
    error:
      typeof error === 'string'
        ? error
        : (error as NormalizedApiPayload) || extractApiErrorMessage(error),
    is_authenticated: false,
  })),

  // Onboarding Actions
  on(AuthActions.checkOnboardingStatus, (state) => ({
    ...state,
    loading: true,
    error: null,
  })),

  on(
    AuthActions.checkOnboardingStatusSuccess,
    (state, { onboardingCompleted, currentStep, completedSteps }) => ({
      ...state,
      loading: false,
      error: null,
      onboarding_completed: onboardingCompleted,
      onboarding_current_step: currentStep,
      onboarding_completed_steps: completedSteps || [],
    }),
  ),

  on(AuthActions.checkOnboardingStatusFailure, (state, { error }) => ({
    ...state,
    loading: false,
    error:
      typeof error === 'string'
        ? error
        : (error as NormalizedApiPayload) || extractApiErrorMessage(error),
  })),

  on(AuthActions.setOnboardingCompleted, (state, { completed }) => ({
    ...state,
    onboarding_completed: completed,
  })),

  // Update User Settings
  on(AuthActions.updateUserSettings, (state) => ({
    ...state,
    loading: true,
  })),

  on(AuthActions.updateUserSettingsSuccess, (state, { user_settings }) => {
    // The server row keeps the user's home app_type (e.g. ORG_ADMIN) and knows
    // nothing about the environment the user switched to. Saving settings must
    // never change the active environment, so keep the one already in the
    // store (saveAuthState mirrors it into vendix_user_environment).
    const activeAppType = state.user_settings?.app_type;
    const newState = {
      ...state,
      user_settings:
        activeAppType && user_settings
          ? { ...user_settings, app_type: activeAppType }
          : user_settings,
      loading: false,
      error: null,
    };
    // Save to localStorage to persist changes
    saveAuthState(newState);
    return newState;
  }),

  on(AuthActions.updateUserSettingsFailure, (state, { error }) => ({
    ...state,
    loading: false,
    error:
      typeof error === 'string'
        ? error
        : (error as NormalizedApiPayload) || extractApiErrorMessage(error),
  })),

  // Default Panel UI (new module detection)
  on(AuthActions.setDefaultPanelUi, (state, { default_panel_ui }) => ({
    ...state,
    default_panel_ui,
  })),

  // Mark Panel UI Seen — actualiza config (incluye new_keys recalculado)
  on(AuthActions.markPanelUiSeenSuccess, (state, { config }) => {
    const currentSettings = state.user_settings || {};
    const newState = {
      ...state,
      user_settings: {
        ...currentSettings,
        config,
      },
    };
    saveAuthState(newState);
    return newState;
  }),

  on(AuthActions.markPanelUiSeenFailure, (state) => state),

  // QUI-1395: solo cambia inicio y favoritos; el resto de la config queda.
  on(AuthActions.startMenuSynced, (state, { preference }) => {
    if (!state.user) return state;
    const currentSettings = state.user_settings || {};
    const newState = {
      ...state,
      user_settings: {
        ...currentSettings,
        config: { ...(currentSettings.config || {}), start_menu: { STORE_ADMIN: preference } },
      },
    };
    saveAuthState(newState);
    return newState;
  }),

  // QUI-1395: solo cambia «Lectura y listas»; el resto de la config queda.
  on(AuthActions.readingPreferencesSynced, (state, { reading }) => {
    if (!state.user) return state;
    const currentSettings = state.user_settings || {};
    const newState = {
      ...state,
      user_settings: {
        ...currentSettings,
        config: { ...(currentSettings.config || {}), reading },
      },
    };
    saveAuthState(newState);
    return newState;
  }),

  // QUI-1446: solo cambia cómo ve y oye a Vex; el resto de la config queda.
  on(AuthActions.vexPreferencesSynced, (state, { vex }) => {
    if (!state.user) return state;
    const currentSettings = state.user_settings || {};
    const newState = {
      ...state,
      user_settings: {
        ...currentSettings,
        config: { ...(currentSettings.config || {}), vex },
      },
    };
    saveAuthState(newState);
    return newState;
  }),

  // QUI-1286: solo reemplaza el mapa de banners; el resto de la config queda.
  on(AuthActions.bannerDismissalsSynced, (state, { banner_dismissals }) => {
    const currentSettings = state.user_settings || {};
    const newState = {
      ...state,
      user_settings: {
        ...currentSettings,
        config: {
          ...(currentSettings.config || {}),
          banner_dismissals,
        },
      },
    };
    saveAuthState(newState);
    return newState;
  }),

  // QUI-1392: solo cambia el orden propio; el resto de la config queda.
  on(AuthActions.panelOrderSynced, (state, { panel_order }) => {
    const currentSettings = state.user_settings || {};
    const { panel_order: _previous, ...config } = currentSettings.config || {};
    const newState = {
      ...state,
      user_settings: {
        ...currentSettings,
        config: panel_order ? { ...config, panel_order } : config,
      },
    };
    saveAuthState(newState);
    return newState;
  }),

  // QUI-1392: solo cambia lo que la persona ocultó; `panel_ui` y el resto quedan.
  on(AuthActions.panelHiddenSynced, (state, { panel_hidden }) => {
    const currentSettings = state.user_settings || {};
    const { panel_hidden: _previous, ...config } = currentSettings.config || {};
    const newState = {
      ...state,
      user_settings: {
        ...currentSettings,
        config: panel_hidden ? { ...config, panel_hidden } : config,
      },
    };
    saveAuthState(newState);
    return newState;
  }),

  /**
   * QUI-289 — parche puntual del logo dentro del snapshot de la tienda.
   *
   * Se persiste con `saveAuthState` porque al recargar la página el arranque
   * rehidrata desde localStorage (`restoreAuthState`) y sin esto el logo viejo
   * volvería. No-op si todavía no hay `user.store`: no inventamos el nodo.
   */
  on(AuthActions.updateStoreLogo, (state, { logo_url }) => {
    const store = (state.user as any)?.store;
    if (!store) return state;

    const newState = {
      ...state,
      user: {
        ...(state.user as any),
        store: { ...store, logo_url },
      },
    };
    saveAuthState(newState);
    return newState;
  }),

  /**
   * QUI-1003 — parche puntual del slug en el snapshot de sesión, con la misma
   * persistencia que el logo. Toca los dos sitios que lo leen: `user.store`
   * (sidebar del panel de tienda) y la entrada con ese id en `user.stores`
   * («Cambiar a tienda» del menú de usuario, que cambia de entorno por slug).
   * Sin `store_id`, la tienda es la de la sesión. No-op si el slug no cambia en
   * ninguno de los dos o si `store_id` no está en el snapshot.
   */
  on(AuthActions.updateStoreSlug, (state, { slug, store_id }) => {
    const user = state.user as any;
    if (!user || !slug) return state;

    const store = user.store;
    const targetId = store_id ?? store?.id;
    const patchStore =
      !!store &&
      store.slug !== slug &&
      (store_id === undefined || store.id === store_id);

    const stores: any[] | undefined = Array.isArray(user.stores)
      ? user.stores
      : undefined;
    const patchStores =
      targetId !== undefined &&
      !!stores?.some((entry) => entry?.id === targetId && entry.slug !== slug);

    if (!patchStore && !patchStores) return state;

    const newState = {
      ...state,
      user: {
        ...user,
        ...(patchStore ? { store: { ...store, slug } } : {}),
        ...(patchStores
          ? {
              stores: stores!.map((entry) =>
                entry?.id === targetId ? { ...entry, slug } : entry,
              ),
            }
          : {}),
      },
    };
    saveAuthState(newState);
    return newState;
  }),

  // Update Store Settings
  on(AuthActions.updateStoreSettings, (state, { store_settings }) => {
    const newState = {
      ...state,
      store_settings: keepAttendance(state.store_settings, store_settings),
      loading: false,
      error: null,
    };
    // Save to localStorage to keep runtime hydration consistent
    saveAuthState(newState);
    return newState;
  }),

  on(AuthActions.storeVoiceModeSynced, (state, { voice_mode }) => {
    const settings = state.store_settings;
    if (!settings || settings.voice?.default_mode === voice_mode) return state;
    const newState = {
      ...state,
      store_settings: { ...settings, voice: { ...settings.voice, default_mode: voice_mode } },
    };
    saveAuthState(newState);
    return newState;
  }),

  // QUI-1484: el celular ya abierto se entera de que la tienda cambió cómo envía a
  // cocina. Si nada cambió, quien lee los ajustes no se entera.
  on(AuthActions.storeKitchenSettingsSynced, (state, { kitchen }) => {
    const settings = state.store_settings;
    if (!settings) return state;
    const current = settings.restaurant as Record<string, unknown> | undefined;
    const changed = Object.entries(kitchen).some(
      ([key, value]) => JSON.stringify(value) !== JSON.stringify(current?.[key]),
    );
    if (!changed) return state;
    const newState = {
      ...state,
      store_settings: { ...settings, restaurant: { ...settings.restaurant, ...kitchen } },
    };
    saveAuthState(newState);
    return newState;
  }),

  on(AuthActions.updateStoreSettingsSuccess, (state, { store_settings }) => {
    const newState = {
      ...state,
      store_settings: keepAttendance(state.store_settings, store_settings),
      loading: false,
      error: null,
    };
    // Save to localStorage to persist changes
    saveAuthState(newState);
    return newState;
  }),
);
