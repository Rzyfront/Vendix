import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { of } from 'rxjs';

import { NotificationsSettingsForm, NotificationsSettings } from './notifications-settings-form.component';
import { NotificationsApiService } from '../../../../../../../core/services/notifications.service';
import { PushSubscriptionService } from '../../../../../../../core/services/push-subscription.service';
import { NotificationSoundsCatalogService } from '../../../../../../../core/services/notification-sounds-catalog.service';
import { NotificationSoundPlayerService } from '../../../../../../../core/services/notification-sound-player.service';
import { ToastService } from '../../../../../../../shared/components/index';

const SETTINGS: NotificationsSettings = {
  email_enabled: true,
  sms_enabled: false,
  low_stock_alerts: true,
  new_order_alerts: true,
  sound_id: 'chime',
  sound_volume: 70,
  sound_muted: false,
};

/**
 * QUI-1196 · «Preferencias generales» without `store:settings:update`: the
 * store-wide controls show but cannot change, so saving never ends in a 403.
 */
describe('NotificationsSettingsForm · solo lectura', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [NotificationsSettingsForm],
      providers: [
        provideZonelessChangeDetection(),
        { provide: NotificationsApiService, useValue: { getSubscriptions: () => of({ data: [] }) } },
        { provide: PushSubscriptionService, useValue: { isSupported: false, permissionState: 'default' } },
        { provide: NotificationSoundsCatalogService, useValue: { getCatalog: () => of([]) } },
        { provide: NotificationSoundPlayerService, useValue: { preview: () => undefined, stopPreview: () => undefined } },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined } },
      ],
    });
  });

  function render(readOnly: boolean) {
    const fixture = TestBed.createComponent(NotificationsSettingsForm);
    fixture.componentRef.setInput('settings', SETTINGS);
    fixture.componentRef.setInput('readOnly', readOnly);
    fixture.detectChanges();
    return fixture;
  }

  it('sin permiso: los ajustes de la tienda quedan deshabilitados, no emiten cambios y lo dice', () => {
    const fixture = render(true);
    const cmp = fixture.componentInstance;
    const emitted: NotificationsSettings[] = [];
    cmp.settingsChange.subscribe((value) => emitted.push(value));

    expect(cmp.form.disabled).toBeTrue();
    cmp.onFieldChange();
    expect(emitted).toEqual([]);
    expect((fixture.nativeElement as HTMLElement).textContent).toContain(
      'Solo lectura: necesitas el permiso para editar los ajustes de la tienda.',
    );
    const range = (fixture.nativeElement as HTMLElement).querySelector('input[type="range"]') as HTMLInputElement;
    expect(range.disabled).toBeTrue();
  });

  it('con permiso: se editan y emiten como antes', () => {
    const fixture = render(false);
    const cmp = fixture.componentInstance;
    const emitted: NotificationsSettings[] = [];
    cmp.settingsChange.subscribe((value) => emitted.push(value));

    expect(cmp.form.enabled).toBeTrue();
    cmp.form.controls.email_enabled.setValue(false);
    cmp.onFieldChange();
    expect(emitted.length).toBe(1);
    expect(emitted[0].email_enabled).toBeFalse();
    expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('Solo lectura');
  });

  it('al recibir el permiso vuelve a habilitar, respetando el silencio del sonido', () => {
    const fixture = render(true);
    fixture.componentRef.setInput('settings', { ...SETTINGS, sound_muted: true });
    fixture.componentRef.setInput('readOnly', false);
    fixture.detectChanges();
    const cmp = fixture.componentInstance;
    expect(cmp.form.controls.email_enabled.enabled).toBeTrue();
    expect(cmp.form.controls.sound_id.disabled).toBeTrue();
  });

  it('r20 H10: el volumen se deshabilita desde su control al silenciar y vuelve al quitar el silencio, y se emite igual', () => {
    const fixture = render(false);
    const cmp = fixture.componentInstance;
    const emitted: NotificationsSettings[] = [];
    cmp.settingsChange.subscribe((value) => emitted.push(value));
    const range = () => (fixture.nativeElement as HTMLElement).querySelector('input[type="range"]') as HTMLInputElement;

    cmp.form.controls.sound_muted.setValue(true);
    cmp.onFieldChange();
    fixture.detectChanges();
    expect(cmp.form.controls.sound_volume.disabled).toBeTrue();
    expect(range().disabled).toBeTrue();
    expect(emitted[0].sound_volume).toBe(70);

    cmp.form.controls.sound_muted.setValue(false);
    cmp.onFieldChange();
    fixture.detectChanges();
    expect(cmp.form.controls.sound_volume.enabled).toBeTrue();
    expect(range().disabled).toBeFalse();
  });
});
