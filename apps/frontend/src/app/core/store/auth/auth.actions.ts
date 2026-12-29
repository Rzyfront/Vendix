import type { StartMenuPreference } from '../../utils/start-menu.util';
import { createAction, props } from '@ngrx/store';
import type { ReadingPreferences } from '../../../shared/utils/panel-reading.util';
import type { VoiceReadoutMode } from '../../services/voice-readout.types';
import type { KitchenPanelSettings } from '../../models/store-settings.interface';
import type { VexPreferences } from '../../services/vex-preferences.service';
import { NormalizedApiPayload } from '../../utils/api-error-handler';
import type { HideablePanel, PanelOrder } from '../../../shared/constants/panel-order';

export const login = createAction(
  '[Auth] Login',
  props<{
    email: string;
    password: string;
    store_slug?: string;
    organization_slug?: string;
    /** QUI-1093: sesiones que el owner eligió cerrar para entrar. */
    close_session_ids?: number[];
  }>(),
);

export const loginSuccess = createAction(
  '[Auth] Login Success',
  props<{
    user: any;
    user_settings?: any;
    store_settings?: any;
    default_panel_ui?: Record<string, Record<string, boolean>>;
    tokens: { access_token: string; refresh_token: string };
    permissions?: string[];
    roles?: string[];
    message?: string;
    updated_environment?: string;
    expires_in?: number;
  }>(),
);

export const loginFailure = createAction(
  '[Auth] Login Failure',
  props<{ error: NormalizedApiPayload | string }>(),
);

// Login Customer Actions
export const loginCustomer = createAction(
  '[Auth] Login Customer',
  props<{
    email: string;
    password: string;
    store_id: number;
  }>(),
);

export const loginCustomerSuccess = createAction(
  '[Auth] Login Customer Success',
  props<{
    user: any;
    user_settings?: any;
    store_settings?: any;
    default_panel_ui?: Record<string, Record<string, boolean>>;
    tokens: { access_token: string; refresh_token: string };
    permissions?: string[];
    roles?: string[];
    message?: string;
    updated_environment?: string;
    expires_in?: number;
  }>(),
);

export const loginCustomerFailure = createAction(
  '[Auth] Login Customer Failure',
  props<{ error: NormalizedApiPayload | string }>(),
);

export const logout = createAction(
  '[Auth] Logout',
  props<{ redirect?: boolean }>()
);

export const logoutSuccess = createAction(
  '[Auth] Logout Success',
  props<{ redirect?: boolean }>()
);

export const refreshToken = createAction(
  '[Auth] Refresh Token',
  props<{ refresh_token: string }>(),
);

export const refreshTokenSuccess = createAction(
  '[Auth] Refresh Token Success',
  props<{
    tokens: { access_token: string; refresh_token: string };
    /** QUI-1375 · Si la tienda lleva asistencia, según el servidor. */
    attendance_enabled?: boolean;
    /** QUI-1392 · Orden del menú de la tienda; `null` = sin orden, ausente = no se sabe. */
    panel_order?: { STORE_ADMIN: PanelOrder } | null;
    /** QUI-1466 · Voz de la tienda; ausente = no se sabe. */
    voice_mode?: VoiceReadoutMode;
  }>(),
);

export const refreshTokenFailure = createAction(
  '[Auth] Refresh Token Failure',
  props<{ error: NormalizedApiPayload | string }>(),
);

export const loadUser = createAction('[Auth] Load User');

export const loadUserSuccess = createAction(
  '[Auth] Load User Success',
  props<{ user: any }>(),
);

export const loadUserFailure = createAction(
  '[Auth] Load User Failure',
  props<{ error: NormalizedApiPayload | string }>(),
);

export const updateUser = createAction(
  '[Auth] Update User',
  props<{ user: any }>(),
);

export const refreshUser = createAction('[Auth] Refresh User');

export const refreshUserSuccess = createAction(
  '[Auth] Refresh User Success',
  props<{ user: any }>(),
);

export const refreshUserFailure = createAction(
  '[Auth] Refresh User Failure',
  props<{ error: NormalizedApiPayload | string }>(),
);

export const clearAuthState = createAction('[Auth] Clear Auth State');

export const checkAuthStatus = createAction('[Auth] Check Auth Status');

export const restoreAuthState = createAction(
  '[Auth] Restore Auth State',
  props<{
    user: any;
    user_settings?: any;
    store_settings?: any;
    default_panel_ui?: Record<string, Record<string, boolean>>;
    tokens: { access_token: string; refresh_token: string };
    permissions?: string[];
    roles?: string[];
  }>(),
);

export const setLoading = createAction(
  '[Auth] Set Loading',
  props<{ loading: boolean }>(),
);

export const setError = createAction(
  '[Auth] Set Error',

  props<{ error: string | null }>(),
);

// Forgot Owner Password

export const forgotOwnerPassword = createAction(
  '[Auth] Forgot Owner Password',

  props<{ organization_slug?: string; email: string }>(),
);

export const forgotOwnerPasswordSuccess = createAction(
  '[Auth] Forgot Owner Password Success',
);

export const forgotOwnerPasswordFailure = createAction(
  '[Auth] Forgot Owner Password Failure',
  props<{ error: NormalizedApiPayload | string }>(),
);

// Reset Owner Password

export const resetOwnerPassword = createAction(
  '[Auth] Reset Owner Password',

  props<{ token: string; new_password: string }>(),
);

export const resetOwnerPasswordSuccess = createAction(
  '[Auth] Reset Owner Password Success',
);

export const resetOwnerPasswordFailure = createAction(
  '[Auth] Reset Owner Password Failure',
  props<{ error: NormalizedApiPayload | string }>(),
);

// Forgot Customer Password

export const forgotCustomerPassword = createAction(
  '[Auth] Forgot Customer Password',

  props<{ email: string; store_id: number }>(),
);

export const forgotCustomerPasswordSuccess = createAction(
  '[Auth] Forgot Customer Password Success',
  props<{ message?: string }>(),
);

export const forgotCustomerPasswordFailure = createAction(
  '[Auth] Forgot Customer Password Failure',
  props<{ error: NormalizedApiPayload | string }>(),
);

// Reset Customer Password

export const resetCustomerPassword = createAction(
  '[Auth] Reset Customer Password',

  props<{ token: string; new_password: string; store_id?: number }>(),
);

export const resetCustomerPasswordSuccess = createAction(
  '[Auth] Reset Customer Password Success',
);

export const resetCustomerPasswordFailure = createAction(
  '[Auth] Reset Customer Password Failure',
  props<{ error: NormalizedApiPayload | string }>(),
);

// Limpia el estado transitorio del flujo "olvidé mi contraseña"
// (evita que la confirmación de un envío previo reaparezca al reabrir el modal).
export const clearPasswordResetState = createAction(
  '[Auth] Clear Password Reset State',
);

// Verify Email
export const verifyEmail = createAction(
  '[Auth] Verify Email',
  props<{ token: string }>(),
);

export const verifyEmailSuccess = createAction('[Auth] Verify Email Success');

export const verifyEmailFailure = createAction(
  '[Auth] Verify Email Failure',
  props<{ error: NormalizedApiPayload | string }>(),
);

// Resend Verification Email
export const resendVerificationEmail = createAction(
  '[Auth] Resend Verification Email',
  props<{ email: string }>(),
);

export const resendVerificationEmailSuccess = createAction(
  '[Auth] Resend Verification Email Success',
);

export const resendVerificationEmailFailure = createAction(
  '[Auth] Resend Verification Email Failure',
  props<{ error: NormalizedApiPayload | string }>(),
);

// Register Customer Actions
export const registerCustomer = createAction(
  '[Auth] Register Customer',
  props<{
    email: string;
    password?: string;
    first_name: string;
    last_name: string;
    store_id: number;
    phone?: string;
    document_type?: string;
    document_number?: string;
    contact_consent?: boolean;
    smart_ads_consent?: boolean;
  }>(),
);

export const registerCustomerSuccess = createAction(
  '[Auth] Register Customer Success',
  props<{
    user: any;
    user_settings?: any;
    store_settings?: any;
    tokens: { access_token: string; refresh_token: string };
    permissions?: string[];
    roles?: string[];
    updated_environment?: string;
  }>(),
);

export const registerCustomerFailure = createAction(
  '[Auth] Register Customer Failure',
  props<{ error: NormalizedApiPayload | string }>(),
);

// Onboarding Actions
export const checkOnboardingStatus = createAction(
  '[Auth] Check Onboarding Status',
);

export const checkOnboardingStatusSuccess = createAction(
  '[Auth] Check Onboarding Status Success',
  props<{
    onboardingCompleted: boolean;
    currentStep?: string;
    completedSteps: string[];
  }>(),
);

export const checkOnboardingStatusFailure = createAction(
  '[Auth] Check Onboarding Status Failure',
  props<{ error: NormalizedApiPayload | string }>(),
);

export const setOnboardingCompleted = createAction(
  '[Auth] Set Onboarding Completed',
  props<{ completed: boolean }>(),
);

// Update User Settings Actions
export const updateUserSettings = createAction(
  '[Auth] Update User Settings',
  props<{ user_settings: any; silent?: boolean }>(),
);

export const updateUserSettingsSuccess = createAction(
  '[Auth] Update User Settings Success',
  props<{ user_settings: any; silent?: boolean }>(),
);

export const updateUserSettingsFailure = createAction(
  '[Auth] Update User Settings Failure',
  props<{ error: NormalizedApiPayload | string }>(),
);

// Default Panel UI (for new module detection)
export const setDefaultPanelUi = createAction(
  '[Auth] Set Default Panel UI',
  props<{ default_panel_ui: Record<string, Record<string, boolean>> }>(),
);

// Mark Panel UI key as seen (remove "Nuevo" badge)
export const markPanelUiSeen = createAction(
  '[Auth] Mark Panel UI Seen',
  props<{ keys: string[]; app_type: string }>(),
);

export const markPanelUiSeenSuccess = createAction(
  '[Auth] Mark Panel UI Seen Success',
  props<{ config: any }>(),
);

/** QUI-1395 · Pantalla de inicio y favoritos de la cuenta, solo en la sesión. */
export const startMenuSynced = createAction(
  '[Auth] Start Menu Synced',
  props<{ preference: StartMenuPreference }>(),
);

/**
 * QUI-1286 · Decisiones sobre banners informativos ya guardadas en la cuenta
 * (`user_settings.config.banner_dismissals`, llave `<scope>:<bannerId>`).
 */
export const bannerDismissalsSynced = createAction(
  '[Auth] Banner Dismissals Synced',
  props<{ banner_dismissals: Record<string, unknown> }>(),
);

/** QUI-1395 · «Lectura y listas» ya guardado en la cuenta (`user_settings.config.reading`). */
export const readingPreferencesSynced = createAction(
  '[Auth] Reading Preferences Synced',
  props<{ reading: ReadingPreferences }>(),
);

/** QUI-1446 · Cómo ve y oye a Vex, ya guardado en la cuenta (`user_settings.config.vex`). */
export const vexPreferencesSynced = createAction(
  '[Auth] Vex Preferences Synced',
  props<{ vex: VexPreferences }>(),
);

/** QUI-1466 · Voz de toda la tienda, recién leída del servidor. */
export const storeVoiceModeSynced = createAction(
  '[Auth] Store Voice Mode Synced',
  props<{ voice_mode: VoiceReadoutMode }>(),
);

/** QUI-1484 · Ajustes de cocina de la tienda, recién leídos del servidor. */
export const storeKitchenSettingsSynced = createAction(
  '[Auth] Store Kitchen Settings Synced',
  props<{ kitchen: KitchenPanelSettings }>(),
);

/** QUI-1395 · Cambió la cantidad por página: las listas con estado propio vuelven a la 1. */
export const pageSizeChanged = createAction('[Auth] Page Size Changed');

/** QUI-1392 · Own panel order already saved in the account; `null` = follows the store. */
export const panelOrderSynced = createAction(
  '[Auth] Panel Order Synced',
  props<{ panel_order: { STORE_ADMIN: PanelOrder } | null }>(),
);

/** QUI-1392 · What the person hid from their own menu, already saved; `null` = nothing. */
export const panelHiddenSynced = createAction(
  '[Auth] Panel Hidden Synced',
  props<{ panel_hidden: Partial<Record<HideablePanel, PanelOrder>> | null }>(),
);

export const markPanelUiSeenFailure = createAction(
  '[Auth] Mark Panel UI Seen Failure',
  props<{ error: NormalizedApiPayload | string }>(),
);

/**
 * QUI-289 — el logo de la tienda que pinta el sidebar (y el header móvil) vive
 * en `user.store.logo_url` del snapshot de auth, que sólo se hidrataba en login.
 * Guardar Configuración persistía el logo en el backend pero el panel seguía
 * mostrando el viejo hasta re-loguear. Esta acción parcha el snapshot con la
 * URL firmada que devuelve `GET /store/settings` tras guardar.
 *
 * `logo_url: null` es válido y significa "la tienda se quedó sin logo".
 */
export const updateStoreLogo = createAction(
  '[Auth] Update Store Logo',
  props<{ logo_url: string | null }>(),
);

/**
 * QUI-1003 — el sidebar pinta el slug desde `user.store.slug` del snapshot de
 * auth, que sólo se hidrataba en login, y el cambio de entorno busca la tienda
 * por slug. Tras editar el slug (Configuración → General o Tiendas de la
 * organización) se parcha aquí, igual que el logo: `user.store` si es la tienda
 * de la sesión y la entrada con ese id en `user.stores`. El layout de
 * organización escucha esta misma acción para su submenú «Tiendas».
 *
 * `store_id` opcional: sin él, la tienda es la de la sesión (la organización
 * puede editar cualquiera de sus tiendas y lo envía siempre).
 */
export const updateStoreSlug = createAction(
  '[Auth] Update Store Slug',
  props<{ slug: string; store_id?: number }>(),
);

// Update Store Settings Actions
export const updateStoreSettings = createAction(
  '[Auth] Update Store Settings',
  props<{ store_settings: any }>(),
);

export const updateStoreSettingsSuccess = createAction(
  '[Auth] Update Store Settings Success',
  props<{ store_settings: any }>(),
);
