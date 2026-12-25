import { AppType } from '../models/environment.enum';

/**
 * Sesión de panel guardada en este navegador. Única fuente de la condición con
 * la que `AppConfigService` entra al panel y con la que `main.ts` decide si la
 * portada puede usar el arranque comercial (SEO-TECH-11). Sin dependencias
 * pesadas: `main.ts` la importa antes de elegir la entrada.
 */

const PANEL_APP_TYPES: readonly AppType[] = [
  AppType.ORG_ADMIN,
  AppType.STORE_ADMIN,
  AppType.VENDIX_ADMIN,
  AppType.STORE_DELIVERY,
  AppType.API_PARTNER_ADMIN,
];

export function isPanelAppType(env: AppType | null | undefined): boolean {
  return !!env && PANEL_APP_TYPES.includes(env);
}

/** Hay usuario y token guardados. Storage bloqueado o JSON dañado = no. */
export function hasStoredAuthState(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    const authState = localStorage.getItem('vendix_auth_state');
    if (!authState) return false;

    const parsed = JSON.parse(authState);
    return !!(parsed?.user && parsed?.tokens?.access_token);
  } catch {
    return false;
  }
}

/** QUI-1395: la persona eligió con qué pantalla de la tienda abre Vendix. */
export function hasStoredHomeScreen(): boolean {
  try {
    const parsed = JSON.parse(localStorage.getItem('vendix_auth_state') ?? 'null');
    return !!parsed?.user_settings?.config?.start_menu?.STORE_ADMIN?.home;
  } catch {
    return false;
  }
}

/**
 * Entorno del último login. Tras un cierre de sesión reciente (< 30 s) lo
 * descarta y limpia la marca; repetir la llamada da el mismo resultado.
 */
export function readStoredUserEnvironment(): AppType | null {
  try {
    if (typeof localStorage === 'undefined') return null;

    // 🔒 SECURITY CHECK: Verificar si el usuario acaba de cerrar sesión recientemente
    const loggedOutRecently = localStorage.getItem('vendix_logged_out_recently');
    if (loggedOutRecently) {
      // Si el logout fue hace menos de 30 segundos, ignorar el environment cachado
      if (Date.now() - parseInt(loggedOutRecently) < 30000) {
        localStorage.removeItem('vendix_user_environment');
        localStorage.removeItem('vendix_logged_out_recently');
        return null;
      }
      // Limpiar bandera si pasó más tiempo
      localStorage.removeItem('vendix_logged_out_recently');
    }

    return localStorage.getItem('vendix_user_environment') as AppType | null;
  } catch {
    return null;
  }
}

/** Entorno de panel al que debe entrar esta sesión, o `null` si no hay. */
export function getPanelSessionEnvironment(): AppType | null {
  const env = readStoredUserEnvironment();
  return isPanelAppType(env) && hasStoredAuthState() ? env : null;
}
