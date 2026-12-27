import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { PosSettingsForm } from './pos-settings-form.component';
import { PosScaleService } from '../../../../pos/services/pos-scale.service';
import { PosCashRegisterService } from '../../../../pos/services/pos-cash-register.service';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { DialogService } from '../../../../../../../shared/components/dialog/dialog.service';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import type { PosSettings } from '../../../../../../../core/models/store-settings.interface';

/** QUI-1284 — «Exigir el código» depende de «Registrar con código de vendedor». */
describe('PosSettingsForm — código de vendedor (QUI-1284)', () => {
  const base = {
    allow_anonymous_sales: false,
    anonymous_sales_as_default: false,
  } as PosSettings;

  function create(settings: PosSettings) {
    TestBed.configureTestingModule({
      providers: [
        { provide: PosScaleService, useValue: {} },
        { provide: PosCashRegisterService, useValue: {} },
        { provide: ToastService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: AuthFacade, useValue: { isRestaurant: () => false } },
      ],
    });
    TestBed.overrideComponent(PosSettingsForm, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(PosSettingsForm);
    fixture.componentRef.setInput('settings', settings);
    fixture.componentRef.setInput('settingsLoaded', true);
    fixture.detectChanges();
    TestBed.tick();
    return fixture.componentInstance;
  }

  it('ambas opciones nacen apagadas y la exigencia no se puede tocar', () => {
    const c = create(base);
    expect(c.sellerCodeEnabledControl.value).toBeFalse();
    expect(c.sellerCodeRequiredControl.value).toBeFalse();
    expect(c.sellerCodeRequiredControl.disabled).toBeTrue();
  });

  it('al encender la principal se habilita la exigencia, y al apagarla se deshabilita', () => {
    const c = create(base);
    c.sellerCodeEnabledControl.setValue(true);
    expect(c.sellerCodeRequiredControl.enabled).toBeTrue();
    c.sellerCodeEnabledControl.setValue(false);
    expect(c.sellerCodeRequiredControl.disabled).toBeTrue();
  });

  it('con los ajustes guardados encendidos la exigencia queda activa', () => {
    const c = create({ ...base, seller_code_enabled: true, seller_code_required: true });
    expect(c.sellerCodeRequiredControl.enabled).toBeTrue();
    expect(c.sellerCodeRequiredControl.value).toBeTrue();
  });

  it('QUI-1224: el diseño nace gráfico y respeta el que la tienda guardó', () => {
    expect(create(base).layoutModeControl.value).toBe('graphic');
    TestBed.resetTestingModule();
    expect(create({ ...base, layout_mode: 'table' }).layoutModeControl.value).toBe('table');
  });
});
