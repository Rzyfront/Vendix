import { Injectable, inject, signal, computed } from '@angular/core';
import { Router } from '@angular/router';
import { Store } from '@ngrx/store';
import { ToastService } from '../../shared/components/toast/toast.service';
import * as AuthActions from '../store/auth/auth.actions';
import { MesaUrlStrategy } from '../routing/mesa-url.strategy';

export type LogoutReason =
  | 'explicit'
  | 'session_expired'
  | 'token_refresh_failed'
  | 'token_refresh_timeout'
  // QUI-1093: tope de usuarios conectados a la vez del plan.
  | 'session_closed_by_owner'
  | 'session_limit_reached'
  // QUI-1228: cerrada desde Configuración → Seguridad.
  | 'session_closed_from_security'
  | 'store_inactive';

/**
 * QUI-1093: aviso que sobrevive a la recarga completa del cierre de sesión y
 * que el login muestra al volver (ver `consumeSessionNotice`).
 */
export const SESSION_NOTICE_STORAGE_KEY = 'vendix_session_notice';

const SESSION_NOTICES: Partial<Record<LogoutReason, string>> = {
  session_closed_by_owner:
    'El dueño de la tienda cerró tu sesión para entrar, porque el plan alcanzó su límite de usuarios conectados a la vez.',
  session_limit_reached:
    'Tu sesión se cerró porque la tienda alcanzó el límite de usuarios conectados a la vez de su plan.',
  session_closed_from_security:
    'Tu sesión se cerró desde Seguridad. Inicia sesión de nuevo.',
  store_inactive:
    'Tu sesión se cerró porque la tienda está inactiva. Elige otra tienda o pide que la reactiven.',
};

/** Lee y borra el aviso pendiente del último cierre de sesión. */
export function consumeSessionNotice(): string | null {
  if (typeof sessionStorage === 'undefined') return null;
  const notice = sessionStorage.getItem(SESSION_NOTICE_STORAGE_KEY);
  if (notice) sessionStorage.removeItem(SESSION_NOTICE_STORAGE_KEY);
  return notice;
}

/**
 * SessionService - Coordina el cierre de sesión de forma centralizada.
 *
 * Responsabilidades:
 * - Evitar múltiples logouts simultáneos
 * - Mostrar UN solo toast apropiado según la razón del cierre
 * - Suprimir notificaciones redundantes de otros componentes
 * - Coordinar la navegación post-logout
 *
 * NOTA: No inyecta TokenRefreshTimerService para evitar dependencia circular.
 * El timer es detenido por auth.effects.ts en logoutSuccess$.
 */
@Injectable({ providedIn: 'root' })
export class SessionService {
  private router = inject(Router);
  private store = inject(Store);
  private toast = inject(ToastService);
  private mesa_url = inject(MesaUrlStrategy);

  // Signal para rastrear si la sesión se está terminando
  private _isTerminating = signal(false);
  private _terminationReason = signal<LogoutReason | null>(null);

  // Computed signals públicos (readonly)
  readonly isTerminating = this._isTerminating.asReadonly();
  readonly terminationReason = computed(() => this._terminationReason());

  // Flag interno para evitar múltiples logouts simultáneos
  private logoutInProgress = false;

  /**
   * Termina la sesión de forma limpia y controlada.
   * Solo se ejecuta una vez, llamadas subsecuentes son ignoradas.
   *
   * @param reason - Razón del cierre de sesión:
   *   - 'explicit': Usuario hizo clic en "Cerrar sesión"
   *   - 'session_expired': La sesión expiró naturalmente
   *   - 'token_refresh_failed': El refresh token falló
   * @param destination - Ruta a la que se recarga la app al terminar
   */
  terminateSession(reason: LogoutReason, destination = '/'): void {
    // Evitar múltiples ejecuciones
    if (this.logoutInProgress || this._isTerminating()) {
      return;
    }

    this.logoutInProgress = true;
    this._isTerminating.set(true);
    this._terminationReason.set(reason);

    // 1. Limpiar toasts existentes para evitar confusión
    this.toast.clear();

    // 2. Mostrar toast apropiado según la razón
    this.showTerminationToast(reason);

    // 3. Limpiar estado de auth y localStorage
    this.store.dispatch(AuthActions.logout({ redirect: false }));

    // 4. Limpiar user environment para que la app use el domain app_type al recargar
    this.clearUserEnvironment();

    // 5. Hacer un hard redirect (a "/" si no se pide otra ruta) para reiniciar la app con el environment correcto
    //    Delay de 1.5s para que el usuario pueda ver el toast antes del redirect
    setTimeout(() => {
      this._isTerminating.set(false);
      this._terminationReason.set(null);
      this.logoutInProgress = false;

      // Hard redirect para reiniciar la app con el environment del dominio
      // (quien entró por el link de una mesa sigue en ella).
      window.location.href = this.mesa_url.withVisit(destination);
    }, 1500);
  }

  /**
   * Limpia el user environment del localStorage.
   * Esto permite que AppConfigService use el domain app_type al reiniciar.
   */
  private clearUserEnvironment(): void {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem('vendix_user_environment');
      localStorage.removeItem('vendix_app_config');
    }
  }

  /**
   * Muestra el toast apropiado según la razón del cierre.
   */
  private showTerminationToast(reason: LogoutReason): void {
    switch (reason) {
      case 'explicit':
        this.toast.success(
          'Has cerrado sesión correctamente',
          'Sesión cerrada',
        );
        break;
      case 'session_expired':
      case 'token_refresh_failed':
        this.toast.info(
          'Tu sesión ha expirado. Por favor inicia sesión nuevamente.',
          'Sesión expirada',
        );
        break;
      case 'session_closed_by_owner':
      case 'session_limit_reached':
      case 'session_closed_from_security':
      case 'store_inactive': {
        const notice = SESSION_NOTICES[reason] ?? '';
        this.toast.warning(notice, 'Sesión cerrada', 6000);
        if (typeof sessionStorage !== 'undefined') {
          sessionStorage.setItem(SESSION_NOTICE_STORAGE_KEY, notice);
        }
        break;
      }
    }
  }

  /**
   * Verifica si se deben suprimir notificaciones/acciones
   * durante el proceso de cierre de sesión.
   *
   * Usar en guards, interceptors y componentes para evitar
   * mostrar toasts redundantes durante el logout.
   */
  shouldSuppressNotifications(): boolean {
    return this._isTerminating();
  }
}
