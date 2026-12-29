import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { SubscriptionAccessService } from '../../../../../../../core/services/subscription-access.service';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { StoreSettingsService } from '../../../../settings/general/services/store-settings.service';
import {
  KdsDisplayService,
  KdsStationsService,
  KdsVoicePreferencesService,
  KdsVoiceService,
} from '../../services';
import { KdsManagePageComponent } from './kds-manage-page.component';

/** QUI-1505 — «Qué se entrega desde cocina» en la configuración del KDS. */
describe('KdsManagePageComponent · qué se entrega desde cocina', () => {
  const settings = signal<{ restaurant: Record<string, unknown> }>({ restaurant: {} });
  let save: jasmine.Spy;
  let response: Subject<unknown>;
  let toastError: jasmine.Spy;

  function page(): KdsManagePageComponent {
    settings.set({ restaurant: {} });
    response = new Subject();
    save = jasmine.createSpy('saveSettingsNow').and.callFake(() => response);
    toastError = jasmine.createSpy('error');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: KdsStationsService, useValue: { stations: signal([]), isLoading: signal(false) } },
        { provide: ToastService, useValue: { error: toastError } },
        { provide: AuthFacade, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings } },
        { provide: StoreSettingsService, useValue: { saveSettingsNow: save } },
        { provide: SubscriptionAccessService, useValue: {} },
        { provide: KdsDisplayService, useValue: {} },
        { provide: KdsVoiceService, useValue: {} },
        { provide: KdsVoicePreferencesService, useValue: {} },
      ],
    }).overrideComponent(KdsManagePageComponent, { set: { template: '', imports: [] } });
    return TestBed.createComponent(KdsManagePageComponent).componentInstance;
  }

  it('sin ajuste muestra lo de siempre: todo encendido menos «Mesa»', () => {
    const component = page();
    const on = component.deliverableOptions
      .filter((option) => component.deliverableTypes()[option.key])
      .map((option) => option.label);
    expect(on).toEqual(['Mostrador', 'Para llevar', 'Domicilio', 'Programados']);
  });

  it('guarda solo el interruptor tocado, uno a la vez', () => {
    const component = page();
    component.setDeliverableType('counter', false);
    expect(save.calls.allArgs()).toEqual([[{ restaurant: { kds_deliverable_types: { counter: false } } }]]);
    expect(component.deliverableTypes().counter).toBeFalse();

    component.setDeliverableType('table', true);
    expect(save).toHaveBeenCalledTimes(1);

    settings.set({ restaurant: { kds_deliverable_types: { counter: false } } });
    response.next({});
    expect(component.savingDeliverable()).toBeFalse();
    expect(component.deliverableTypes().counter).toBeFalse();
  });

  it('si no se pudo guardar, el interruptor vuelve a como estaba y avisa', () => {
    const component = page();
    component.setDeliverableType('counter', false);
    response.error(new Error('sin conexión'));
    expect(component.deliverableTypes().counter).toBeTrue();
    expect(toastError).toHaveBeenCalled();
  });
});
