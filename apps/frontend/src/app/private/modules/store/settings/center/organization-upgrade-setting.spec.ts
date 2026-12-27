import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { EnvironmentContextService } from '../../../../../core/services/environment-context.service';
import { EnvironmentSwitchService } from '../../../../../core/services/environment-switch.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { GlobalFacade } from '../../../../../core/store/global.facade';
import { ConfirmOutcome, DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { OrganizationUpgradeSetting } from './editors/organization-upgrade.setting';
import { SettingsDraftService } from './settings-draft.service';

describe('QUI-1394 · Convertir en organización con cambios sin guardar', () => {
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;
  let upgradeAccountType: jasmine.Spy;
  let performEnvironmentSwitch: jasmine.Spy;
  let save: jasmine.Spy;
  const dirty = signal(false);
  const valid = signal(true);

  beforeEach(() => {
    dirty.set(true);
    valid.set(true);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm', 'confirmChoice']);
    dialog.confirm.and.resolveTo(true);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'warning']);
    upgradeAccountType = jasmine.createSpy('upgradeAccountType').and.returnValue(of({}));
    performEnvironmentSwitch = jasmine.createSpy('performEnvironmentSwitch').and.resolveTo(true);
    save = jasmine.createSpy('save').and.callFake(async () => {
      dirty.set(false);
      return true;
    });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: { isOwner: () => true } },
        {
          provide: GlobalFacade,
          useValue: { userContext: signal({ organization: { account_type: 'SINGLE_STORE' } }) },
        },
        { provide: EnvironmentContextService, useValue: { upgradeAccountType } },
        { provide: EnvironmentSwitchService, useValue: { performEnvironmentSwitch } },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: toast },
      ],
    });
    TestBed.runInInjectionContext(() =>
      TestBed.inject(SettingsDraftService).register({
        dirty,
        valid,
        saving: signal(false),
        save,
        discard: () => dirty.set(false),
      }),
    );
  });

  const upgrade = async (choice?: ConfirmOutcome): Promise<void> => {
    if (choice) dialog.confirmChoice.and.resolveTo(choice);
    await TestBed.createComponent(OrganizationUpgradeSetting).componentInstance.upgrade();
  };

  it('sin cambios pendientes convierte sin preguntar más', async () => {
    dirty.set(false);
    await upgrade();
    expect(dialog.confirmChoice).not.toHaveBeenCalled();
    expect(performEnvironmentSwitch).toHaveBeenCalledOnceWith('ORG_ADMIN');
  });

  it('«Guardar y convertir» guarda antes de convertir', async () => {
    await upgrade('confirm');
    expect(save).toHaveBeenCalledBefore(upgradeAccountType);
    expect(performEnvironmentSwitch).toHaveBeenCalled();
  });

  it('cerrar la pregunta, un dato inválido o un guardado fallido no convierten ni pierden lo escrito', async () => {
    await upgrade('dismiss');
    valid.set(false);
    await upgrade('confirm');
    expect(toast.warning).toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    valid.set(true);
    save.and.resolveTo(false);
    await upgrade('confirm');
    expect(save).toHaveBeenCalled();
    expect(upgradeAccountType).not.toHaveBeenCalled();
    expect(dirty()).toBeTrue();
  });

  it('«Convertir sin guardar» suelta los cambios solo si la cuenta se convirtió', async () => {
    upgradeAccountType.and.returnValue(throwError(() => new Error('sin conexión')));
    await upgrade('cancel');
    expect(toast.error).toHaveBeenCalled();
    expect(dirty()).toBeTrue();

    upgradeAccountType.and.returnValue(of({}));
    await upgrade('cancel');
    expect(save).not.toHaveBeenCalled();
    expect(dirty()).toBeFalse();
    expect(performEnvironmentSwitch).toHaveBeenCalled();
  });
});
