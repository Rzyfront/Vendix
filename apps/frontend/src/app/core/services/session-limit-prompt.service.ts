import {
  ApplicationRef,
  EnvironmentInjector,
  Injectable,
  createComponent,
  inject,
} from '@angular/core';

import { SessionLimitModalComponent } from '../../shared/components/session-limit-modal/session-limit-modal.component';
import { SessionLimitOwnerPrompt } from '../utils/session-limit';

/**
 * QUI-1093 — abre el aviso del owner (tope de sesiones del plan alcanzado) y
 * resuelve con los ids de las sesiones elegidas para cerrar, o `null` si la
 * persona canceló. Lo usan el login y el cambio de la organización a la tienda.
 */
@Injectable({ providedIn: 'root' })
export class SessionLimitPromptService {
  private readonly injector = inject(EnvironmentInjector);
  private readonly appRef = inject(ApplicationRef);

  chooseSessionsToClose(prompt: SessionLimitOwnerPrompt): Promise<number[] | null> {
    return new Promise<number[] | null>((resolve) => {
      const ref = createComponent(SessionLimitModalComponent, {
        environmentInjector: this.injector,
      });
      ref.setInput('message', prompt.message);
      ref.setInput('sessions', prompt.sessions);
      ref.setInput('sessionsToClose', prompt.sessionsToClose);

      let settled = false;
      const settle = (value: number[] | null) => {
        if (settled) return;
        settled = true;
        confirmSub.unsubscribe();
        cancelSub.unsubscribe();
        resolve(value);
        // Deja terminar la animación/efecto de cierre antes de desmontar.
        queueMicrotask(() => {
          this.appRef.detachView(ref.hostView);
          ref.destroy();
        });
      };

      const confirmSub = ref.instance.confirm.subscribe((ids) => settle(ids));
      const cancelSub = ref.instance.cancel.subscribe(() => settle(null));

      this.appRef.attachView(ref.hostView);
      const host = (ref.hostView as unknown as { rootNodes: HTMLElement[] }).rootNodes[0];
      document.body.appendChild(host);
    });
  }
}
