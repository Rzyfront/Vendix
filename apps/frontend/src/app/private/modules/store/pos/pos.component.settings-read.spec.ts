import { BehaviorSubject, of, Subject, throwError } from 'rxjs';
import { PosComponent } from './pos.component';

/**
 * QUI-1396 — Como cajero, quiero que el POS abra rápido: la configuración se
 * pide una sola vez, aunque la copia del inicio de sesión venga incompleta.
 */
describe('POS: configuración al abrir (QUI-1396)', () => {
  const fresh = { data: { pos: { cash_register: {}, customer_queue: {} } } };

  const open = (login: unknown, getSettings: jasmine.Spy) => {
    const component = Object.create(PosComponent.prototype) as any;
    Object.assign(component, {
      store: { select: () => new BehaviorSubject(login) },
      settingsService: { getSettings },
      destroyRef: { onDestroy: () => () => undefined },
      posSettingsHydrationRequested: false,
      posSettingsMissing: false,
      applyPosSettings: jasmine.createSpy('applyPosSettings'),
    });
    component.loadStoreSettings();
    return component;
  };

  it('con la copia incompleta pide una vez y aplica lo que llega', () => {
    const answer = new Subject<any>();
    const getSettings = jasmine.createSpy('getSettings').and.returnValue(answer);
    const component = open({ general: {} }, getSettings);
    expect(component.applyPosSettings).not.toHaveBeenCalled();
    answer.next(fresh);
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(component.applyPosSettings).toHaveBeenCalledWith(fresh.data);
  });

  it('si esa lectura falla, la copia incompleta tiene otro intento', () => {
    const getSettings = jasmine
      .createSpy('getSettings')
      .and.returnValues(throwError(() => new Error('red')), of(fresh));
    const component = open({ general: {} }, getSettings);
    expect(getSettings).toHaveBeenCalledTimes(2);
    expect(component.applyPosSettings).toHaveBeenCalledWith(fresh.data);
  });

  it('con la copia completa la aplica y no reintenta si la lectura falla', () => {
    const getSettings = jasmine
      .createSpy('getSettings')
      .and.returnValue(throwError(() => new Error('red')));
    const component = open(fresh.data, getSettings);
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(component.applyPosSettings).toHaveBeenCalledOnceWith(fresh.data);
  });
});
