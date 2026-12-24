import { inject, InjectionToken, Injector } from '@angular/core';

import { StoreSettingsFacade } from '../../core/store/store-settings/store-settings.facade';

/**
 * Zona horaria IANA de la tienda activa, para componentes compartidos que
 * también se usan fuera del panel de una tienda. Devuelve `null` cuando no hay
 * sesión de tienda disponible; quien la lee usa entonces el reloj del equipo.
 */
export const STORE_TIMEZONE = new InjectionToken<() => string | null>('STORE_TIMEZONE', {
  providedIn: 'root',
  factory: () => {
    const injector = inject(Injector);
    let facade: StoreSettingsFacade | null | undefined;
    return () => {
      try {
        facade ??= injector.get(StoreSettingsFacade);
        return facade.timezone();
      } catch {
        return null;
      }
    };
  },
});
