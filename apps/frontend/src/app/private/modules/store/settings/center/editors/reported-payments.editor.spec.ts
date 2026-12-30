import { provideZonelessChangeDetection } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { MultiSelectorComponent } from '../../../../../../shared/components/multi-selector/multi-selector.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { By } from '@angular/platform-browser';
import { StoreSettingsService } from '../../general/services/store-settings.service';
import { StoreRolesService } from '../../roles/services/store-roles.service';
import { SettingsDraftService } from '../settings-draft.service';
import { ReportedPaymentsEditor } from './reported-payments.editor';

/** QUI-1519 · Como dueño, quiero decidir si mis meseros avisan pagos y qué roles lo hacen. */
describe('ReportedPaymentsEditor', () => {
  let fixture: ComponentFixture<ReportedPaymentsEditor>;
  let saveSettingsNow: jasmine.Spy;
  let drafts: SettingsDraftService;
  let settings: Record<string, unknown>;

  const roles = () => fixture.debugElement.query(By.directive(MultiSelectorComponent))?.componentInstance as MultiSelectorComponent;
  const turnOn = async () => {
    (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('app-toggle button, app-toggle input')!.click();
    await fixture.whenStable();
  };

  beforeEach(async () => {
    settings = {};
    saveSettingsNow = jasmine.createSpy('saveSettingsNow').and.callFake((changes: object) => {
      settings = { ...settings, ...changes };
      return of({ data: settings });
    });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreSettingsService, useValue: { getSettings: () => of({ data: settings }), saveSettingsNow } },
        { provide: AuthFacade, useValue: { updateStoreLogo: () => undefined, updateStoreSlug: () => undefined } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: StoreRolesService, useValue: { listRoles: () => of([{ name: 'cashier' }, { name: 'customer' }]) } },
      ],
    });
    fixture = TestBed.createComponent(ReportedPaymentsEditor);
    drafts = TestBed.inject(SettingsDraftService);
    await fixture.whenStable();
  });

  it('empieza apagado y sin pedir roles', () => {
    expect(roles()).toBeUndefined();
    expect(drafts.dirty()).toBeFalse();
  });

  it('al encenderlo queda elegido el mesero y se guarda', async () => {
    await turnOn();
    expect(roles().selectedValues()).toEqual(['waiter']);
    expect(roles().options().map((option) => option.label)).toEqual(['Cajero', 'Mesero']);
    expect(await drafts.save()).toBeTrue();
    expect(saveSettingsNow).toHaveBeenCalledOnceWith({ reported_payments: { enabled: true } });
  });

  it('encendido sin ningún rol no se puede guardar', async () => {
    await turnOn();
    roles().toggleOption({ value: 'waiter', label: 'Mesero' });
    await fixture.whenStable();
    expect(drafts.valid()).toBeFalse();
  });
});
