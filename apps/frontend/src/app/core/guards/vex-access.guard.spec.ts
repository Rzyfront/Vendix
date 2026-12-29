import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { Subject } from 'rxjs';

import { StoreSettingsService } from '../../private/modules/store/settings/general/services/store-settings.service';
import { ToastService } from '../../shared/components/toast/toast.service';
import { AuthFacade } from '../store/auth/auth.facade';
import { StoreSettingsFacade } from '../store/store-settings/store-settings.facade';
import { vexAccessGuard } from './vex-access.guard';

/**
 * QUI-1466 · Como dueño, quiero que Vex en otro equipo use la voz que dejé para
 * la tienda, para que no siga gastando saldo de IA después de recargar.
 */
describe('vexAccessGuard', () => {
  const enter = (settings: unknown) => {
    const answer = new Subject<unknown>();
    const getSettings = jasmine.createSpy('getSettings').and.returnValue(answer);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: { isOwner: () => true } },
        { provide: StoreSettingsFacade, useValue: { settings: signal(settings), vexEnabled: () => true } },
        { provide: StoreSettingsService, useValue: { getSettings } },
        { provide: Router, useValue: { navigateByUrl: () => undefined } },
        { provide: ToastService, useValue: { info: () => undefined } },
      ],
    });
    const result = TestBed.runInInjectionContext(() => vexAccessGuard({} as any, {} as any));
    return { result, answer, getSettings };
  };

  it('con la copia de la sesión entra de una vez y relee los ajustes de la tienda', async () => {
    const { result, answer, getSettings } = enter({ vex: { enabled: true } });
    expect(await result).toBeTrue();
    expect(getSettings).toHaveBeenCalledTimes(1);
    // Sin conexión no pasa nada: sigue con la copia.
    expect(() => answer.error(new Error('sin conexión'))).not.toThrow();
  });

  it('sin el ajuste de Vex espera la lectura antes de decidir', async () => {
    const { result, answer, getSettings } = enter(null);
    expect(getSettings).toHaveBeenCalledOnceWith({ forceRefresh: true });
    answer.next({ data: {} });
    expect(await result).toBeTrue();
  });
});
